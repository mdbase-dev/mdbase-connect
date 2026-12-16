//! Per-socket push backpressure.
//!
//! The Workers runtime queues every WebSocket send without limit and reports
//! no buffered amount, so this object bounds what it hands each socket instead:
//! at most [`WINDOW_BYTES`] per [`WINDOW_MS`]. Over budget, an `items` push is
//! replaced by its `head` push (the client reads the items itself: a resync),
//! ephemeral stream messages are dropped, and state pushes (`head`, `closed`)
//! are always sent, so a socket never misses that the log moved or ended.
//!
//! Stream membership events are never dropped either: a socket that missed a
//! `left` would never correct it. They have their own [`MEMBERSHIP_QUEUE_BYTES`]
//! per window; a socket due more than that is closed instead
//! ([`Verdict::Overflow`]), and its client joins again from a fresh one.

use std::collections::BTreeMap;

use mdbn_log_service::hub::PushClass;
use mdbn_log_service::limits::MEMBERSHIP_QUEUE_BYTES;

/// Bytes one socket may be sent per window before pushes degrade.
pub const WINDOW_BYTES: u64 = 1 << 20;
/// Window length.
pub const WINDOW_MS: i64 = 1_000;

/// What to send for one push.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// The push itself.
    Send,
    /// Its `head` fallback: the client resyncs by reading.
    Resync,
    /// Nothing.
    Drop,
    /// Nothing, and the socket must close: it would miss a membership event.
    /// Every later push to it is dropped.
    Overflow,
}

/// What one socket was sent in its current window.
#[derive(Debug)]
struct Window {
    start: i64,
    bytes: u64,
    membership_bytes: u64,
    /// Outlasts the window: the socket is closing.
    overflowed: bool,
}

/// Bytes sent per socket in its current window.
#[derive(Debug, Default)]
pub struct PushBudget {
    sockets: BTreeMap<u64, Window>,
}

impl PushBudget {
    /// Decide for a push of `bytes` to `to`, and charge what is sent. `fallback`
    /// is the size of the push's `head` fallback, when it has one.
    pub fn admit(
        &mut self,
        to: u64,
        now: i64,
        class: PushClass,
        bytes: u64,
        fallback: Option<u64>,
    ) -> Verdict {
        let w = self.sockets.entry(to).or_insert(Window {
            start: now,
            bytes: 0,
            membership_bytes: 0,
            overflowed: false,
        });
        if w.overflowed {
            return Verdict::Drop;
        }
        if now - w.start >= WINDOW_MS || now < w.start {
            w.start = now;
            w.bytes = 0;
            w.membership_bytes = 0;
        }
        let fits = w.bytes.saturating_add(bytes) <= WINDOW_BYTES;
        let (verdict, charged) = match class {
            PushClass::Membership => {
                let membership = w.membership_bytes.saturating_add(bytes);
                if membership > MEMBERSHIP_QUEUE_BYTES as u64 {
                    w.overflowed = true;
                    return Verdict::Overflow;
                }
                w.membership_bytes = membership;
                (Verdict::Send, bytes)
            }
            PushClass::State => (Verdict::Send, bytes),
            _ if fits => (Verdict::Send, bytes),
            PushClass::Items => match fallback {
                Some(head) => (Verdict::Resync, head),
                None => (Verdict::Drop, 0),
            },
            PushClass::Ephemeral => (Verdict::Drop, 0),
        };
        w.bytes = w.bytes.saturating_add(charged);
        verdict
    }

    /// The socket closed.
    pub fn forget(&mut self, to: u64) {
        self.sockets.remove(&to);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_flooded_socket_resyncs_instead_of_buffering_and_recovers_next_window() {
        let mut b = PushBudget::default();
        let item = WINDOW_BYTES / 4;
        let sent: Vec<_> = (0..6)
            .map(|_| b.admit(1, 0, PushClass::Items, item, Some(40)))
            .collect();
        assert_eq!(&sent[..4], &[Verdict::Send; 4]);
        assert_eq!(&sent[4..], &[Verdict::Resync; 2]);
        // State is never dropped; stream traffic is.
        assert_eq!(b.admit(1, 10, PushClass::State, 40, None), Verdict::Send);
        assert_eq!(
            b.admit(1, 10, PushClass::Ephemeral, 10, None),
            Verdict::Drop
        );
        // Another socket has its own budget.
        assert_eq!(
            b.admit(2, 10, PushClass::Items, item, Some(40)),
            Verdict::Send
        );
        // The next window sends items again.
        assert_eq!(
            b.admit(1, WINDOW_MS, PushClass::Items, item, Some(40)),
            Verdict::Send
        );
    }

    const MEMBERSHIP: u64 = MEMBERSHIP_QUEUE_BYTES as u64;

    #[test]
    fn membership_events_are_sent_up_to_their_budget_and_the_next_one_overflows() {
        let mut b = PushBudget::default();
        let half = MEMBERSHIP / 2;
        let event = |b: &mut PushBudget, to, now, bytes| {
            b.admit(to, now, PushClass::Membership, bytes, None)
        };
        assert_eq!(event(&mut b, 1, 0, half), Verdict::Send);
        assert_eq!(event(&mut b, 1, 0, half), Verdict::Send);
        assert_eq!(event(&mut b, 1, 999, 1), Verdict::Overflow);
        // The socket is closing: nothing follows, in this window or the next.
        for class in [
            PushClass::Membership,
            PushClass::State,
            PushClass::Items,
            PushClass::Ephemeral,
        ] {
            assert_eq!(b.admit(1, 999, class, 1, Some(1)), Verdict::Drop);
            assert_eq!(b.admit(1, WINDOW_MS, class, 1, Some(1)), Verdict::Drop);
        }
        // Another socket is not held back, and its next window is a full one.
        assert_eq!(event(&mut b, 2, 0, MEMBERSHIP), Verdict::Send);
        assert_eq!(event(&mut b, 2, WINDOW_MS, MEMBERSHIP), Verdict::Send);
        // A closed socket leaves nothing behind.
        b.forget(1);
        assert_eq!(event(&mut b, 1, WINDOW_MS, 1), Verdict::Send);
    }

    #[test]
    fn other_pushes_do_not_use_up_the_membership_budget() {
        let mut b = PushBudget::default();
        for class in [PushClass::Items, PushClass::State] {
            b.admit(1, 0, class, WINDOW_BYTES, Some(40));
        }
        assert_eq!(b.admit(1, 0, PushClass::Ephemeral, 1, None), Verdict::Drop);
        assert_eq!(
            b.admit(1, 0, PushClass::Membership, MEMBERSHIP, None),
            Verdict::Send
        );
    }
}
