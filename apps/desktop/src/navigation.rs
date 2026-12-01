use tauri::Url;

pub(crate) fn allows_fixture_navigation(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("tauri.localhost")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

#[cfg(test)]
mod tests {
    use super::allows_fixture_navigation;
    use tauri::Url;

    #[test]
    fn navigation_accepts_only_the_tauri_local_asset_origin() {
        for allowed in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html",
        ] {
            assert!(
                allows_fixture_navigation(&Url::parse(allowed).unwrap()),
                "{allowed}"
            );
        }

        for denied in [
            "https://tauri.localhost/",
            "http://tauri.localhost.evil.test/",
            "http://evil.test/",
            "http://localhost:1420/",
            "http://tauri.localhost:8080/",
            "http://user@tauri.localhost/",
            "file:///index.html",
            "tauri://localhost/",
        ] {
            assert!(
                !allows_fixture_navigation(&Url::parse(denied).unwrap()),
                "{denied}"
            );
        }
    }
}
