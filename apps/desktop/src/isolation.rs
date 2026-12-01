use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

const MUTEX_PREFIX: &str = "Local\\ProcOrbit.RustFixture.Verify.";
const PROFILE_DIRECTORY: &str = "verification";

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct VerificationId(String);

impl VerificationId {
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        let bytes = value.as_bytes();
        let is_hyphen = |index| matches!(index, 8 | 13 | 18 | 23);
        if bytes.len() != 36
            || bytes.iter().enumerate().any(|(index, byte)| {
                if is_hyphen(index) {
                    *byte != b'-'
                } else {
                    !byte.is_ascii_digit() && !(b'a'..=b'f').contains(byte)
                }
            })
            || bytes[14] != b'4'
            || !matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
        {
            return Err("verification instance must be a canonical lowercase UUID v4".to_owned());
        }
        Ok(Self(value.to_owned()))
    }

    pub(crate) fn parse_launch_args<I, S>(args: I) -> Result<(Self, PathBuf), String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let args: Vec<OsString> = args
            .into_iter()
            .map(|argument| argument.as_ref().to_owned())
            .collect();
        if args.len() != 4
            || args[0] != OsStr::new("--verify-instance")
            || args[2] != OsStr::new("--profile-root")
        {
            return Err("expected exactly: --verify-instance <canonical UUID v4> --profile-root <existing local directory>".to_owned());
        }
        let value = args[1]
            .to_str()
            .ok_or_else(|| "verification instance must be valid UTF-8".to_owned())?;
        let id = Self::parse(value)?;
        Ok((id, PathBuf::from(&args[3])))
    }

    pub(crate) fn mutex_name(&self) -> String {
        format!("{MUTEX_PREFIX}{}.Instance", self.0)
    }

    pub(crate) fn profile_path(&self, app_local_data: &Path) -> PathBuf {
        app_local_data.join(PROFILE_DIRECTORY).join(&self.0)
    }
}

pub(crate) fn prepare_runtime_profile(
    app_local_data: &Path,
    id: &VerificationId,
) -> io::Result<PathBuf> {
    validate_local_absolute_path(app_local_data)?;
    ensure_existing_directory_tree(app_local_data)?;
    let verification_root = app_local_data.join(PROFILE_DIRECTORY);
    match fs::create_dir(&verification_root) {
        Ok(()) => ensure_existing_directory(&verification_root)?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            ensure_existing_directory(&verification_root)?;
        }
        Err(error) => return Err(error),
    }

    let profile = id.profile_path(app_local_data);
    fs::create_dir(&profile)?;
    ensure_existing_directory(&profile)?;

    let canonical_root = fs::canonicalize(app_local_data)?;
    let canonical_profile = fs::canonicalize(&profile)?;
    if !canonical_profile.starts_with(&canonical_root) {
        return Err(invalid_path(
            "runtime profile escaped the application data directory",
        ));
    }
    Ok(canonical_profile)
}

fn validate_local_absolute_path(path: &Path) -> io::Result<()> {
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
    {
        return Err(invalid_path(
            "application data path must be absolute and normalized",
        ));
    }

    #[cfg(windows)]
    {
        use std::path::Prefix;
        let drive = match path.components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
                _ => {
                    return Err(invalid_path(
                        "application data path must be on a local disk",
                    ));
                }
            },
            _ => {
                return Err(invalid_path(
                    "application data path must be on a local disk",
                ));
            }
        };
        let drive_root = [drive as u16, b':' as u16, b'\\' as u16, 0];
        let drive_type = unsafe { windows_mutex::GetDriveTypeW(drive_root.as_ptr()) };
        if !matches!(drive_type, 2 | 3 | 6) {
            return Err(invalid_path(
                "application data path must be on a local disk",
            ));
        }
    }

    Ok(())
}

fn ensure_existing_directory_tree(path: &Path) -> io::Result<()> {
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component.as_os_str());
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        ensure_existing_directory(&current)?;
    }
    Ok(())
}

fn ensure_existing_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if is_reparse_point(&metadata) {
        return Err(invalid_path(
            "application data path contains a symbolic link or reparse point",
        ));
    }
    if !metadata.is_dir() {
        return Err(invalid_path(
            "application data path component is not a directory",
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

fn invalid_path(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

pub(crate) struct InstanceGuard {
    #[cfg(windows)]
    handle: std::ptr::NonNull<std::ffi::c_void>,
    #[cfg(windows)]
    _main_thread_only: std::marker::PhantomData<std::rc::Rc<()>>,
}

impl InstanceGuard {
    pub(crate) fn acquire(id: &VerificationId) -> io::Result<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;

            let name: Vec<u16> = OsStr::new(&id.mutex_name())
                .encode_wide()
                .chain(Some(0))
                .collect();
            unsafe { windows_mutex::SetLastError(0) };
            let handle = unsafe { windows_mutex::CreateMutexW(std::ptr::null(), 1, name.as_ptr()) };
            let handle = std::ptr::NonNull::new(handle).ok_or_else(io::Error::last_os_error)?;
            if unsafe { windows_mutex::GetLastError() } == windows_mutex::ERROR_ALREADY_EXISTS {
                unsafe { windows_mutex::CloseHandle(handle.as_ptr()) };
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "verification instance namespace is already owned",
                ));
            }
            Ok(Self {
                handle,
                _main_thread_only: std::marker::PhantomData,
            })
        }

        #[cfg(not(windows))]
        {
            let _ = id;
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "verification instance ownership is supported only on Windows",
            ))
        }
    }
}

#[cfg(windows)]
impl Drop for InstanceGuard {
    fn drop(&mut self) {
        unsafe {
            windows_mutex::ReleaseMutex(self.handle.as_ptr());
            windows_mutex::CloseHandle(self.handle.as_ptr());
        }
    }
}

#[cfg(windows)]
mod windows_mutex {
    use std::ffi::c_void;

    pub const ERROR_ALREADY_EXISTS: u32 = 183;

    #[link(name = "Kernel32")]
    unsafe extern "system" {
        pub fn CreateMutexW(
            mutex_attributes: *const c_void,
            initial_owner: i32,
            name: *const u16,
        ) -> *mut c_void;
        pub fn GetLastError() -> u32;
        pub fn SetLastError(error: u32);
        pub fn ReleaseMutex(handle: *mut c_void) -> i32;
        pub fn CloseHandle(handle: *mut c_void) -> i32;
        pub fn GetDriveTypeW(root_path: *const u16) -> u32;
    }
}

#[cfg(test)]
mod tests {
    use super::{VerificationId, prepare_runtime_profile};
    use std::ffi::OsString;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "procorbit-isolation-test-{}-{}",
                std::process::id(),
                NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).expect("test directory should be unique");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).expect("test owns its temporary directory");
        }
    }

    #[test]
    fn verification_identity_and_profile_root_require_exact_arguments() {
        let root = TestDirectory::new();
        let args = vec![
            OsString::from("--verify-instance"),
            OsString::from("550e8400-e29b-41d4-a716-446655440000"),
            OsString::from("--profile-root"),
            root.path().as_os_str().to_owned(),
        ];
        let (id, parsed_root) = VerificationId::parse_launch_args(args.clone()).unwrap();
        assert_eq!(
            id,
            VerificationId::parse("550e8400-e29b-41d4-a716-446655440000").unwrap()
        );
        assert_eq!(parsed_root, root.path());

        assert!(
            VerificationId::parse_launch_args([
                "--verify-instance",
                "550e8400-e29b-11d4-a716-446655440000",
                "--profile-root",
                "C:\\temporary"
            ])
            .is_err()
        );
        assert!(VerificationId::parse_launch_args(["--verify-instance"]).is_err());
        assert!(
            VerificationId::parse_launch_args([
                "--verify-instance",
                "550e8400-e29b-41d4-a716-446655440000",
                "--profile-root",
                "C:\\temporary",
                "--unexpected"
            ])
            .is_err()
        );
        assert!(VerificationId::parse_launch_args(std::iter::empty::<&str>()).is_err());
    }

    #[test]
    fn verification_mutex_namespace_cannot_collide_with_python_production_names() {
        let id = VerificationId::parse("550e8400-e29b-41d4-a716-446655440000").unwrap();
        assert_eq!(
            id.mutex_name(),
            "Local\\ProcOrbit.RustFixture.Verify.550e8400-e29b-41d4-a716-446655440000.Instance"
        );
        assert_ne!(id.mutex_name(), "Local\\ProcOrbit.Instance");
        assert!(!id.mutex_name().contains("ProcOrbit.Show"));
        assert_ne!(
            id.profile_path(Path::new("C:\\local-data")),
            VerificationId::parse("550e8400-e29b-41d4-a716-446655440001")
                .unwrap()
                .profile_path(Path::new("C:\\local-data"))
        );
    }

    #[test]
    fn profile_creation_is_per_run_and_existing_paths_fail_closed() {
        let root = TestDirectory::new();
        let id = VerificationId::parse("550e8400-e29b-41d4-a716-446655440000").unwrap();
        let profile = prepare_runtime_profile(root.path(), &id).unwrap();

        assert!(profile.is_absolute());
        assert!(profile.is_dir());
        assert!(profile.starts_with(fs::canonicalize(root.path()).unwrap()));
        assert!(prepare_runtime_profile(root.path(), &id).is_err());

        let other_id = VerificationId::parse("550e8400-e29b-41d4-a716-446655440001").unwrap();
        let other_profile = prepare_runtime_profile(root.path(), &other_id).unwrap();
        assert_ne!(profile, other_profile);
    }

    #[test]
    fn relative_or_traversing_profile_roots_are_rejected() {
        let id = VerificationId::parse("550e8400-e29b-41d4-a716-446655440000").unwrap();
        assert!(prepare_runtime_profile(Path::new("relative-root"), &id).is_err());

        let root = TestDirectory::new();
        let traversing = root.path().join("..").join("outside");
        assert!(prepare_runtime_profile(&traversing, &id).is_err());

        let missing = root.path().join("not-created-by-the-application");
        assert!(prepare_runtime_profile(&missing, &id).is_err());
        assert!(!missing.exists());
    }

    #[cfg(windows)]
    #[test]
    fn network_profile_roots_are_rejected() {
        let id = VerificationId::parse("550e8400-e29b-41d4-a716-446655440000").unwrap();
        assert!(prepare_runtime_profile(Path::new(r"\\server\share\fixture"), &id).is_err());
    }

    #[test]
    fn non_directory_runtime_root_is_rejected() {
        let root = TestDirectory::new();
        let file = root.path().join("not-a-directory");
        fs::write(&file, b"fixture").unwrap();
        let id = VerificationId::parse("550e8400-e29b-41d4-a716-446655440000").unwrap();

        assert!(prepare_runtime_profile(&file, &id).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn duplicate_verification_mutex_is_rejected_and_released_for_reuse() {
        use super::InstanceGuard;

        let id = VerificationId::parse(&format!(
            "550e8400-e29b-41d4-a716-{:012x}",
            std::process::id()
        ))
        .unwrap();
        let primary = InstanceGuard::acquire(&id).unwrap();
        assert!(InstanceGuard::acquire(&id).is_err());
        drop(primary);
        assert!(InstanceGuard::acquire(&id).is_ok());
    }
}
