use std::error::Error;
use std::fmt::{Display, Formatter};

use crate::{ProcessSnapshot, ProcessSource, ProcessState};

/// Coordinates one source, assigns monotonically increasing snapshot
/// sequences, and applies each snapshot to the in-memory process state.
pub struct ProcessApplication<S> {
    source: S,
    state: ProcessState,
    next_sequence: u64,
}

impl<S> ProcessApplication<S> {
    pub const fn new(source: S) -> Self {
        Self {
            source,
            state: ProcessState::new(),
            next_sequence: 1,
        }
    }

    pub const fn state(&self) -> &ProcessState {
        &self.state
    }
}

impl<S: ProcessSource> ProcessApplication<S> {
    pub fn refresh(&mut self) -> Result<&ProcessSnapshot, RefreshError<S::Error>> {
        let sequence = self.next_sequence;
        let next_sequence = sequence
            .checked_add(1)
            .ok_or(RefreshError::SequenceExhausted)?;
        let scan = self.source.scan().map_err(RefreshError::Source)?;
        self.next_sequence = next_sequence;

        let applied = self.state.apply(ProcessSnapshot::from_scan(sequence, scan));
        debug_assert!(applied, "the application assigns increasing sequences");
        Ok(self
            .state
            .snapshot()
            .expect("a successful refresh stores its snapshot"))
    }
}

#[derive(Debug)]
pub enum RefreshError<E> {
    Source(E),
    SequenceExhausted,
}

impl<E: Display> Display for RefreshError<E> {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Source(error) => write!(formatter, "process source failed: {error}"),
            Self::SequenceExhausted => formatter.write_str("snapshot sequence exhausted"),
        }
    }
}

impl<E: Error + 'static> Error for RefreshError<E> {}
