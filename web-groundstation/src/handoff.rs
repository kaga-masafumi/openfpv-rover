//! Hardware-free authority and stale-proposal gate for CP07.
//!
//! This is deliberately not connected to the rover command socket. CP07 may
//! delegate only STOP proposals; motion actions remain unavailable until later
//! checkpoints define and validate their limits.

use std::collections::HashSet;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::time::Instant;

const MAX_AI_LEASE: Duration = Duration::from_secs(1);
const MAX_OBSERVATION_AGE: Duration = Duration::from_millis(350);
const MAX_SEEN_IDS: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Owner {
    Manual,
    Ai,
    Stopping,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Action {
    Stop,
}

#[derive(Clone, Debug)]
pub(crate) struct Proposal {
    pub session: u64,
    pub id: String,
    pub generation: u64,
    pub action: Action,
    pub observed_at: Instant,
    pub expires_at: Instant,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Reject {
    NotDelegated,
    Generation,
    Duplicate,
    Capacity,
    StaleObservation,
    Expired,
    OutsideLease,
    AlreadyQueued,
    InvalidId,
}

#[derive(Debug)]
pub(crate) struct Handoff {
    session: u64,
    owner: Owner,
    generation: u64,
    lease_until: Option<Instant>,
    pending: Option<Proposal>,
    seen_ids: HashSet<String>,
}

impl Default for Handoff {
    fn default() -> Self {
        Self::with_session(0)
    }
}

impl Handoff {
    pub(crate) fn with_session(session: u64) -> Self {
        Self {
            session,
            owner: Owner::Manual,
            generation: 0,
            lease_until: None,
            pending: None,
            seen_ids: HashSet::new(),
        }
    }

    pub(crate) fn session(&self) -> u64 {
        self.session
    }

    pub(crate) fn owner(&self) -> Owner {
        self.owner
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    /// Transfer the proposal gate only from a manually armed, non-RTH state
    /// after a deliberate operator confirmation. The lease is intentionally
    /// short and capped here instead of trusting a caller's requested value.
    pub(crate) fn delegate(
        &mut self,
        now: Instant,
        confirmed: bool,
        manually_armed: bool,
        rth_live: bool,
        requested_lease: Duration,
    ) -> Result<u64, Reject> {
        if self.owner != Owner::Manual || !confirmed || !manually_armed || rth_live {
            return Err(Reject::NotDelegated);
        }
        if requested_lease.is_zero() || requested_lease > MAX_AI_LEASE {
            return Err(Reject::OutsideLease);
        }
        self.generation = self.generation.checked_add(1).ok_or(Reject::Generation)?;
        self.owner = Owner::Ai;
        self.lease_until = Some(now + requested_lease.min(MAX_AI_LEASE));
        self.pending = None;
        self.seen_ids.clear();
        Ok(self.generation)
    }

    /// Queue at most one fresh STOP proposal. It cannot carry a motion action
    /// because `Action` intentionally has no motion variants in CP07.
    pub(crate) fn submit(&mut self, proposal: Proposal, now: Instant) -> Result<(), Reject> {
        if self.owner != Owner::Ai {
            return Err(Reject::NotDelegated);
        }
        if proposal.session != self.session || proposal.generation != self.generation {
            return Err(Reject::Generation);
        }
        if proposal.id.is_empty() || proposal.id.len() > 64 {
            return Err(Reject::InvalidId);
        }
        if self.pending.is_some() {
            return Err(Reject::AlreadyQueued);
        }
        if self.seen_ids.contains(&proposal.id) {
            return Err(Reject::Duplicate);
        }
        if self.seen_ids.len() >= MAX_SEEN_IDS {
            return Err(Reject::Capacity);
        }
        if now < proposal.observed_at
            || now.duration_since(proposal.observed_at) > MAX_OBSERVATION_AGE
        {
            return Err(Reject::StaleObservation);
        }
        if proposal.expires_at <= now {
            return Err(Reject::Expired);
        }
        if self
            .lease_until
            .is_none_or(|until| proposal.expires_at > until || now >= until)
        {
            return Err(Reject::OutsideLease);
        }
        self.seen_ids.insert(proposal.id.clone());
        self.pending = Some(proposal);
        Ok(())
    }

    pub(crate) fn take_stop(&mut self, now: Instant) -> bool {
        let Some(proposal) = self.pending.take() else {
            return false;
        };
        if proposal.action != Action::Stop
            || proposal.session != self.session
            || proposal.generation != self.generation
            || proposal.expires_at <= now
            || self.owner != Owner::Ai
        {
            return false;
        }
        self.request_stop();
        true
    }

    /// Human input, STOP, link loss, or lease expiry invalidates every queued
    /// intent before the existing local STOP path runs.
    pub(crate) fn request_stop(&mut self) {
        if self.owner == Owner::Stopping {
            return;
        }
        self.generation = self.generation.saturating_add(1);
        self.owner = Owner::Stopping;
        self.lease_until = None;
        self.pending = None;
        self.seen_ids.clear();
    }

    /// A protocol STOP ACK is required before the gate returns to manual.
    /// This records protocol acknowledgement, not physical wheel stoppage.
    pub(crate) fn acknowledge_stop(&mut self) -> bool {
        if self.owner != Owner::Stopping {
            return false;
        }
        self.owner = Owner::Manual;
        self.pending = None;
        true
    }

    pub(crate) fn poll_expiry(&mut self, now: Instant) -> bool {
        if self.owner == Owner::Ai && self.lease_until.is_some_and(|until| now >= until) {
            self.request_stop();
            return true;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stop(id: &str, generation: u64, now: Instant) -> Proposal {
        Proposal {
            session: 0,
            id: id.into(),
            generation,
            action: Action::Stop,
            observed_at: now,
            expires_at: now + Duration::from_millis(400),
        }
    }

    fn delegated(now: Instant) -> Handoff {
        let mut handoff = Handoff::default();
        handoff
            .delegate(now, true, true, false, Duration::from_millis(900))
            .unwrap();
        handoff
    }

    #[test]
    fn delegation_requires_explicit_confirmation_manual_arm_and_no_rth() {
        let now = Instant::now();
        for (confirmed, armed, rth) in [
            (false, true, false),
            (true, false, false),
            (true, true, true),
        ] {
            let mut handoff = Handoff::default();
            assert_eq!(
                Err(Reject::NotDelegated),
                handoff.delegate(now, confirmed, armed, rth, Duration::from_millis(500))
            );
            assert_eq!(Owner::Manual, handoff.owner());
        }
        let mut handoff = Handoff::default();
        assert_eq!(
            Err(Reject::OutsideLease),
            handoff.delegate(now, true, true, false, Duration::from_secs(2))
        );
    }

    #[test]
    fn fresh_current_generation_stop_is_queued_and_consumed_once() {
        let now = Instant::now();
        let mut handoff = delegated(now);
        let mut proposal = stop("s1", handoff.generation(), now);
        proposal.session = handoff.session();
        assert_eq!(Ok(()), handoff.submit(proposal, now));
        assert_eq!(Owner::Ai, handoff.owner());
        assert!(handoff.take_stop(now));
        assert_eq!(Owner::Stopping, handoff.owner());
        assert!(!handoff.take_stop(now));
        assert!(handoff.acknowledge_stop());
        assert_eq!(Owner::Manual, handoff.owner());
    }

    #[test]
    fn takeover_invalidates_queued_intent_and_old_generation() {
        let now = Instant::now();
        let mut handoff = delegated(now);
        let old_generation = handoff.generation();
        let mut proposal = stop("s1", old_generation, now);
        proposal.session = handoff.session();
        assert_eq!(Ok(()), handoff.submit(proposal, now));
        handoff.request_stop();
        assert!(handoff.generation() > old_generation);
        assert_eq!(Owner::Stopping, handoff.owner());
        assert!(!handoff.take_stop(now));
        let mut late = stop("late", old_generation, now);
        late.session = handoff.session();
        assert_eq!(Err(Reject::NotDelegated), handoff.submit(late, now));
        assert!(handoff.acknowledge_stop());
        assert_eq!(Owner::Manual, handoff.owner());
    }

    #[test]
    fn stale_expired_and_duplicate_proposals_are_rejected() {
        let now = Instant::now();
        let mut handoff = delegated(now);
        let generation = handoff.generation();
        let mut stale = stop("stale", generation, now - Duration::from_secs(1));
        assert_eq!(
            Err(Reject::StaleObservation),
            handoff.submit(stale.clone(), now)
        );
        stale = stop("expired", generation, now);
        stale.expires_at = now;
        assert_eq!(Err(Reject::Expired), handoff.submit(stale, now));
        let mut proposal = stop("once", generation, now);
        proposal.session = handoff.session();
        assert_eq!(Ok(()), handoff.submit(proposal.clone(), now));
        assert_eq!(
            Err(Reject::AlreadyQueued),
            handoff.submit(proposal.clone(), now)
        );
        handoff.take_stop(now);
        handoff.acknowledge_stop();
        handoff
            .delegate(now, true, true, false, Duration::from_millis(500))
            .unwrap();
        assert_eq!(Err(Reject::Generation), handoff.submit(proposal, now));
    }

    #[test]
    fn proposals_from_another_operator_session_are_rejected() {
        let now = Instant::now();
        let mut handoff = Handoff::with_session(22);
        handoff
            .delegate(now, true, true, false, Duration::from_millis(900))
            .unwrap();
        let proposal = stop("old-session", handoff.generation(), now);
        assert_eq!(Err(Reject::Generation), handoff.submit(proposal, now));
    }

    #[test]
    fn lease_expiry_enters_stopping_and_does_not_redelegate() {
        let now = Instant::now();
        let mut handoff = delegated(now);
        assert!(!handoff.poll_expiry(now + Duration::from_millis(899)));
        assert!(handoff.poll_expiry(now + Duration::from_millis(900)));
        assert_eq!(Owner::Stopping, handoff.owner());
        assert_eq!(
            Err(Reject::NotDelegated),
            handoff.delegate(now, true, true, false, Duration::from_millis(200))
        );
        assert!(handoff.acknowledge_stop());
        assert_eq!(
            Ok(3),
            handoff.delegate(now, true, true, false, Duration::from_millis(200))
        );
    }
}
