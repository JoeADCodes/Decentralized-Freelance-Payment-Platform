//! Unit tests for the reputation contract.
//!
//! Deploys a real escrow contract so the "job must be completed" and
//! "caller must be a participant" checks are exercised for real.

#![cfg(test)]

use crate::{
    DataKey, ReputationContract, ReputationContractClient, ReputationError, TTL_EXTEND_TO,
    TTL_THRESHOLD,
};
use escrow::{EscrowContract, EscrowContractClient, Milestone};
use interface::{EscrowData, EscrowError, EscrowStatus};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger},
    token::StellarAssetClient,
    xdr, Address, BytesN, Env, Map, Symbol, TryFromVal, Val, Vec,
};

struct Fx {
    env: Env,
    escrow: Address,
    reputation: Address,
    client: Address,
    freelancer: Address,
    token: Address,
}

fn milestones(env: &Env, amounts: &[i128]) -> Vec<Milestone> {
    let mut v = Vec::new(env);
    for a in amounts {
        v.push_back(Milestone {
            amount: *a,
            released: false,
            released_amount: 0,
            deadline: 0,
        });
    }
    v
}

fn setup() -> Fx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let client = Address::generate(&env);
    let freelancer = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &token).mint(&client, &10_000);

    let escrow = env.register(EscrowContract, (&admin,));
    let reputation = env.register(ReputationContract, (&admin,));
    // The escrow's `init` rejects the escrow's own address (or an account) as the
    // dispute contract, so use a distinct registered contract as the placeholder.
    EscrowContractClient::new(&env, &escrow).init(&admin, &reputation);
    ReputationContractClient::new(&env, &reputation).init(&admin, &escrow);

    Fx {
        env,
        escrow,
        reputation,
        client,
        freelancer,
        token,
    }
}

impl Fx {
    fn escrow_client(&self) -> EscrowContractClient<'_> {
        EscrowContractClient::new(&self.env, &self.escrow)
    }
    fn rep_client(&self) -> ReputationContractClient<'_> {
        ReputationContractClient::new(&self.env, &self.reputation)
    }

    fn funded(&self) -> u64 {
        let ec = self.escrow_client();
        let id = ec.create(
            &self.client,
            &self.freelancer,
            &self.token,
            &milestones(&self.env, &[1_000]),
            &10_000,
        );
        ec.fund(&id);
        id
    }

    fn completed(&self) -> u64 {
        let id = self.funded();
        self.escrow_client().release_milestone(&id, &0);
        id
    }

    /// A completed escrow of `amount` between `payer` and the freelancer.
    fn completed_with(&self, payer: &Address, amount: i128) -> u64 {
        StellarAssetClient::new(&self.env, &self.token).mint(payer, &amount);
        let ec = self.escrow_client();
        let id = ec.create(
            payer,
            &self.freelancer,
            &self.token,
            &milestones(&self.env, &[amount]),
            &10_000,
        );
        ec.fund(&id);
        ec.release_milestone(&id, &0);
        id
    }
}

// ---------------------------------------------------------------------------
// Event log helpers
// ---------------------------------------------------------------------------

/// Decode the data map of the first event named `name` in the event log.
fn event_data(env: &Env, name: &str) -> Val {
    for e in env.events().all().events() {
        let xdr::ContractEventBody::V0(body) = &e.body;
        let Some(topic0) = body.topics.first() else {
            continue;
        };
        let topic_val = Val::try_from_val(env, topic0).unwrap();
        if Symbol::try_from_val(env, &topic_val).unwrap() == Symbol::new(env, name) {
            return Val::try_from_val(env, &body.data).unwrap();
        }
    }
    panic!("event {name:?} not found");
}

/// Read a named field out of an event's data map.
fn field<T: TryFromVal<Env, Val>>(env: &Env, data: &Val, name: &str) -> T {
    let map = Map::<Symbol, Val>::try_from_val(env, data).unwrap();
    let value = map.get(Symbol::new(env, name)).unwrap();
    T::try_from_val(env, &value).unwrap()
}

// ---------------------------------------------------------------------------
// submit validation
// ---------------------------------------------------------------------------

#[test]
fn submit_before_completion_is_rejected() {
    let f = setup();
    let id = f.funded();
    let res = f.rep_client().try_submit(&f.client, &f.freelancer, &id, &5);
    assert!(matches!(res, Err(Ok(ReputationError::EscrowNotCompleted))));
}

#[test]
fn submit_unknown_escrow_is_rejected() {
    let f = setup();
    let res = f
        .rep_client()
        .try_submit(&f.client, &f.freelancer, &404, &5);
    assert!(matches!(res, Err(Ok(ReputationError::EscrowNotFound))));
}

#[test]
fn submit_with_invalid_score_is_rejected() {
    let f = setup();
    let id = f.completed();
    for score in [0u32, 6, 100] {
        let res = f
            .rep_client()
            .try_submit(&f.client, &f.freelancer, &id, &score);
        assert!(
            matches!(res, Err(Ok(ReputationError::InvalidScore))),
            "score {score} must be rejected"
        );
    }
}

#[test]
fn submit_by_non_participant_is_rejected() {
    let f = setup();
    let id = f.completed();
    let stranger = Address::generate(&f.env);
    let res = f.rep_client().try_submit(&stranger, &f.freelancer, &id, &5);
    assert!(matches!(res, Err(Ok(ReputationError::Unauthorized))));
}

#[test]
fn submit_with_wrong_ratee_is_rejected() {
    let f = setup();
    let id = f.completed();
    let stranger = Address::generate(&f.env);
    // The client may only rate the freelancer of this job.
    let res = f.rep_client().try_submit(&f.client, &stranger, &id, &5);
    assert!(matches!(res, Err(Ok(ReputationError::InvalidRatee))));
}

#[test]
fn duplicate_rating_is_rejected() {
    let f = setup();
    let id = f.completed();
    f.rep_client().submit(&f.client, &f.freelancer, &id, &5);
    let res = f.rep_client().try_submit(&f.client, &f.freelancer, &id, &4);
    assert!(matches!(res, Err(Ok(ReputationError::AlreadyRated))));
}

#[test]
fn zero_weight_rating_is_rejected_and_nothing_is_stored() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let client = Address::generate(&env);
    let freelancer = Address::generate(&env);
    let admin = Address::generate(&env);
    let escrow = env.register(MockEscrow, ());
    MockEscrowClient::new(&env, &escrow).init(&EscrowData {
        client: client.clone(),
        freelancer: freelancer.clone(),
        token: env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address(),
        total_amount: 0,
        milestones: Vec::new(&env),
        status: EscrowStatus::Completed,
        created_at: 0,
        expiry: 10_000,
    });

    let reputation = env.register(ReputationContract, (&admin,));
    let rep = ReputationContractClient::new(&env, &reputation);
    rep.init(&admin, &escrow);

    let res = rep.try_submit(&client, &freelancer, &0, &5);
    assert!(matches!(res, Err(Ok(ReputationError::ZeroWeight))));
    let aggregate = rep.get_aggregate(&freelancer);
    assert_eq!(aggregate.count, 0);
    assert_eq!(aggregate.weight, 0);
    assert!(matches!(
        rep.try_get_rating(&client, &0),
        Err(Ok(ReputationError::NotFound))
    ));

    MockEscrowClient::new(&env, &escrow).set_total_amount(&1_000);
    rep.submit(&client, &freelancer, &1, &4);

    let aggregate = rep.get_aggregate(&freelancer);
    assert_eq!(aggregate.count, 1);
    assert_eq!(aggregate.weight, 1_000);
    assert_eq!(aggregate.total_score, 4_000);
}

// ---------------------------------------------------------------------------
// weighted aggregate
// ---------------------------------------------------------------------------

#[test]
fn both_parties_rate_and_aggregate_updates() {
    let f = setup();
    let id = f.completed();

    f.rep_client().submit(&f.client, &f.freelancer, &id, &5);
    f.rep_client().submit(&f.freelancer, &f.client, &id, &4);

    // The escrow is 1_000, so each aggregate is weighted by 1_000.
    let freelancer_agg = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(freelancer_agg.count, 1);
    assert_eq!(freelancer_agg.weight, 1_000);
    assert_eq!(freelancer_agg.total_score, 5_000);

    let client_agg = f.rep_client().get_aggregate(&f.client);
    assert_eq!(client_agg.count, 1);
    assert_eq!(client_agg.weight, 1_000);
    assert_eq!(client_agg.total_score, 4_000);

    let rating = f.rep_client().get_rating(&f.client, &id);
    assert_eq!(rating.score, 5);
    assert_eq!(rating.ratee, f.freelancer);
}

#[test]
fn aggregate_equal_size_jobs_is_the_plain_average() {
    let f = setup();
    let other_client = Address::generate(&f.env);
    let id_a = f.completed_with(&f.client, 500);
    let id_b = f.completed_with(&other_client, 500);

    f.rep_client().submit(&f.client, &f.freelancer, &id_a, &5);
    f.rep_client()
        .submit(&other_client, &f.freelancer, &id_b, &3);

    let agg = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(agg.count, 2);
    assert_eq!(agg.weight, 1_000);
    assert_eq!(agg.total_score, 4_000);
    // Average = total_score / weight = 4.0
    assert_eq!(agg.total_score / agg.weight, 4);
}

#[test]
fn aggregate_weights_ratings_by_escrow_amount() {
    let f = setup();
    let big_client = Address::generate(&f.env);
    let small = f.completed_with(&f.client, 100);
    let big = f.completed_with(&big_client, 900);

    f.rep_client().submit(&f.client, &f.freelancer, &small, &5);
    f.rep_client().submit(&big_client, &f.freelancer, &big, &1);

    let agg = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(agg.count, 2);
    assert_eq!(agg.weight, 1_000);
    // 5*100 + 1*900 = 1_400, so average 1.4 — the low score on the big job dominates.
    assert_eq!(agg.total_score, 1_400);
}

#[test]
fn every_escrow_between_the_same_pair_counts() {
    let f = setup();
    // A small test job, then a much larger one, between the same two parties.
    let first = f.completed_with(&f.client, 10);
    let second = f.completed_with(&f.client, 990);

    f.rep_client().submit(&f.client, &f.freelancer, &first, &5);
    f.rep_client().submit(&f.client, &f.freelancer, &second, &1);

    // Both ratings count: the large job is not discarded by the earlier one.
    let agg = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(agg.count, 2);
    assert_eq!(agg.weight, 1_000);
    // 5*10 + 1*990 = 1_040
    assert_eq!(agg.total_score, 1_040);
}

#[test]
fn a_single_escrow_cannot_count_twice() {
    let f = setup();
    let id = f.completed_with(&f.client, 100);
    f.rep_client().submit(&f.client, &f.freelancer, &id, &5);

    let res = f.rep_client().try_submit(&f.client, &f.freelancer, &id, &1);
    assert!(matches!(res, Err(Ok(ReputationError::AlreadyRated))));

    let agg = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(agg.count, 1);
    assert_eq!(agg.weight, 100);
    assert_eq!(agg.total_score, 500);
}

#[test]
fn raw_ratings_are_preserved_for_both_escrows() {
    let f = setup();
    let first = f.completed_with(&f.client, 100);
    let second = f.completed_with(&f.client, 900);
    f.rep_client().submit(&f.client, &f.freelancer, &first, &5);
    f.rep_client().submit(&f.client, &f.freelancer, &second, &1);

    // Both raw ratings remain readable, and both are in the aggregate.
    assert_eq!(f.rep_client().get_rating(&f.client, &first).score, 5);
    assert_eq!(f.rep_client().get_rating(&f.client, &second).score, 1);
    assert_eq!(f.rep_client().get_aggregate(&f.freelancer).count, 2);
}

#[test]
fn aggregate_for_unknown_address_is_empty() {
    let f = setup();
    let agg = f.rep_client().get_aggregate(&Address::generate(&f.env));
    assert_eq!(agg.count, 0);
    assert_eq!(agg.total_score, 0);
    assert_eq!(agg.weight, 0);
}

#[test]
fn aggregate_stays_correct_with_many_ratings() {
    let f = setup();

    // 60 distinct raters, each completing a 10-unit job. The aggregate that
    // `submit` maintains has to stay exact as it grows.
    let mut expected_total: u64 = 0;
    for i in 0..60u32 {
        let payer = Address::generate(&f.env);
        let id = f.completed_with(&payer, 10);
        let score = (i % 5) + 1; // 1..=5
        f.rep_client().submit(&payer, &f.freelancer, &id, &score);
        expected_total += (score as u64) * 10;
    }

    let agg = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(agg.count, 60);
    assert_eq!(agg.weight, 600);
    assert_eq!(agg.total_score, expected_total);
}

// ---------------------------------------------------------------------------
// A switchable escrow, to prove `get_aggregate` never calls it
// ---------------------------------------------------------------------------

#[contracttype]
enum MockKey {
    Escrow,
    Failing,
    Decimals,
}

/// Token stand-in that only reports `decimals()`, so tests can model tokens
/// with any precision (18-decimal ERC-20-style tokens, 0-decimal tokens, ...).
#[contract]
pub struct MockToken;

#[contractimpl]
impl MockToken {
    pub fn init(env: Env, decimals: u32) {
        env.storage().instance().set(&MockKey::Decimals, &decimals);
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&MockKey::Decimals).unwrap()
    }
}

/// Minimal escrow stand-in for one `Completed` job. It can be switched to
/// erroring on `get`, so that only a reputation contract that does **not**
/// cross-call the escrow can still answer a read.
#[contract]
pub struct MockEscrow;

#[contractimpl]
impl MockEscrow {
    pub fn init(env: Env, escrow: EscrowData) {
        env.storage().instance().set(&MockKey::Escrow, &escrow);
        env.storage().instance().set(&MockKey::Failing, &false);
    }

    pub fn set_failing(env: Env, failing: bool) {
        env.storage().instance().set(&MockKey::Failing, &failing);
    }

    pub fn set_token(env: Env, token: Address) {
        let mut escrow: EscrowData = env.storage().instance().get(&MockKey::Escrow).unwrap();
        escrow.token = token;
        env.storage().instance().set(&MockKey::Escrow, &escrow);
    }

    pub fn set_total_amount(env: Env, amount: i128) {
        let mut escrow: EscrowData = env.storage().instance().get(&MockKey::Escrow).unwrap();
        escrow.total_amount = amount;
        env.storage().instance().set(&MockKey::Escrow, &escrow);
    }

    pub fn get(env: Env, _escrow_id: u64) -> Result<EscrowData, EscrowError> {
        if env
            .storage()
            .instance()
            .get::<_, bool>(&MockKey::Failing)
            .unwrap_or(false)
        {
            return Err(EscrowError::NotFound);
        }
        env.storage()
            .instance()
            .get(&MockKey::Escrow)
            .ok_or(EscrowError::NotFound)
    }
}

#[test]
fn get_aggregate_does_not_call_the_escrow() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let client = Address::generate(&env);
    let freelancer = Address::generate(&env);
    let admin = Address::generate(&env);

    let escrow = env.register(MockEscrow, ());
    MockEscrowClient::new(&env, &escrow).init(&EscrowData {
        client: client.clone(),
        freelancer: freelancer.clone(),
        token: env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address(),
        total_amount: 1_000,
        milestones: Vec::new(&env),
        status: EscrowStatus::Completed,
        created_at: 0,
        expiry: 10_000,
    });

    let reputation = env.register(ReputationContract, (&admin,));
    let rep = ReputationContractClient::new(&env, &reputation);
    rep.init(&admin, &escrow);

    rep.submit(&client, &freelancer, &0, &5);
    assert_eq!(rep.get_aggregate(&freelancer).count, 1);

    // Take the escrow away. A read that still fetched the weight from it would
    // drop the rating (the derived implementation returned a zero aggregate
    // here); the maintained aggregate must be unaffected.
    MockEscrowClient::new(&env, &escrow).set_failing(&true);

    let agg = rep.get_aggregate(&freelancer);
    assert_eq!(agg.count, 1);
    assert_eq!(agg.weight, 1_000);
    assert_eq!(agg.total_score, 5_000);
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

#[test]
fn rated_event_carries_resulting_aggregate() {
    let f = setup();
    let id = f.completed();
    f.rep_client().submit(&f.client, &f.freelancer, &id, &5);

    let data = event_data(&f.env, "rated");
    let ratee: Address = field(&f.env, &data, "ratee");
    let count: u64 = field(&f.env, &data, "count");
    let total_score: u64 = field(&f.env, &data, "total_score");

    assert_eq!(ratee, f.freelancer);
    assert_eq!(count, 1);
    assert_eq!(total_score, 5_000);
}

// ---------------------------------------------------------------------------
// authorization
// ---------------------------------------------------------------------------

#[test]
fn init_rejects_a_front_runner() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let reputation = env.register(ReputationContract, (&admin,));
    let client = ReputationContractClient::new(&env, &reputation);
    let attacker = Address::generate(&env);
    let escrow = Address::generate(&env);
    let res = client.try_init(&attacker, &escrow);
    assert!(matches!(res, Err(Ok(ReputationError::Unauthorized))));
    // The deployer can still initialize afterwards.
    client.init(&admin, &escrow);
}

#[test]
#[should_panic]
fn init_requires_admin_auth() {
    // Fresh env with no mocked auths: `admin.require_auth()` must panic.
    let env = Env::default();
    let admin = Address::generate(&env);
    let reputation = env.register(ReputationContract, (&admin,));
    let escrow = Address::generate(&env);
    ReputationContractClient::new(&env, &reputation).init(&admin, &escrow);
}

#[test]
fn set_escrow_contract_before_init_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let reputation = env.register(ReputationContract, (Address::generate(&env),));
    let escrow = Address::generate(&env);
    let res = ReputationContractClient::new(&env, &reputation).try_set_escrow_contract(&escrow);
    assert!(matches!(res, Err(Ok(ReputationError::NotInitialized))));
}

#[test]
fn set_escrow_contract_updates_the_trusted_contract() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let client = Address::generate(&env);
    let freelancer = Address::generate(&env);
    let admin = Address::generate(&env);
    let unavailable_escrow = Address::generate(&env);
    let escrow = env.register(MockEscrow, ());
    MockEscrowClient::new(&env, &escrow).init(&EscrowData {
        client: client.clone(),
        freelancer: freelancer.clone(),
        token: env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address(),
        total_amount: 1_000,
        milestones: Vec::new(&env),
        status: EscrowStatus::Completed,
        created_at: 0,
        expiry: 10_000,
    });

    let reputation = env.register(ReputationContract, (&admin,));
    let rep = ReputationContractClient::new(&env, &reputation);
    rep.init(&admin, &unavailable_escrow);
    rep.set_escrow_contract(&escrow);
    env.ledger()
        .set_timestamp(1_000 + crate::ESCROW_CONTRACT_TIMELOCK_SECONDS);
    rep.apply_escrow_contract();

    rep.submit(&client, &freelancer, &0, &5);
    assert_eq!(rep.get_aggregate(&freelancer).total_score, 5_000);
}

#[test]
#[should_panic]
fn set_escrow_contract_requires_admin_auth() {
    let f = setup();
    f.env.set_auths(&[]);
    f.rep_client()
        .set_escrow_contract(&Address::generate(&f.env));
}

#[test]
#[should_panic]
fn submit_requires_rater_auth() {
    // Complete a job while auths are mocked, then disable mocking so the
    // missing rater authorization must panic.
    let f = setup();
    let id = f.completed();
    f.env.set_auths(&[]);
    f.rep_client().submit(&f.client, &f.freelancer, &id, &5);
}

// ---------------------------------------------------------------------------
// decimals normalization
// ---------------------------------------------------------------------------

fn token_with_decimals(env: &Env, decimals: u32) -> Address {
    let token = env.register(MockToken, ());
    MockTokenClient::new(env, &token).init(&decimals);
    token
}

/// A reputation contract over a mock escrow whose job is paid in `token`.
fn mock_rep<'a>(
    env: &'a Env,
    token: &Address,
    total_amount: i128,
) -> (
    ReputationContractClient<'a>,
    MockEscrowClient<'a>,
    Address,
    Address,
) {
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = Address::generate(env);
    let freelancer = Address::generate(env);
    let admin = Address::generate(env);

    let escrow = env.register(MockEscrow, ());
    let mock = MockEscrowClient::new(env, &escrow);
    mock.init(&EscrowData {
        client: client.clone(),
        freelancer: freelancer.clone(),
        token: token.clone(),
        total_amount,
        milestones: Vec::new(env),
        status: EscrowStatus::Completed,
        created_at: 0,
        expiry: 10_000,
    });

    let reputation = env.register(ReputationContract, (&admin,));
    let rep = ReputationContractClient::new(env, &reputation);
    rep.init(&admin, &escrow);
    (rep, mock, client, freelancer)
}

#[test]
fn eighteen_decimal_job_does_not_overflow() {
    let env = Env::default();
    // 100 tokens of an 18-decimal asset = 10^20 base units, above u64::MAX.
    let token = token_with_decimals(&env, 18);
    let (rep, _, client, freelancer) = mock_rep(&env, &token, 100 * 10i128.pow(18));

    rep.submit(&client, &freelancer, &0, &5);

    let agg = rep.get_aggregate(&freelancer);
    assert_eq!(agg.count, 1);
    // 100 whole tokens at the 7-decimal weight scale.
    assert_eq!(agg.weight, 100 * 10u64.pow(7));
    assert_eq!(agg.total_score, 5 * 100 * 10u64.pow(7));
}

#[test]
fn same_whole_amount_weighs_the_same_across_token_decimals() {
    let env = Env::default();
    let t18 = token_with_decimals(&env, 18);
    let t7 = token_with_decimals(&env, 7);
    let t0 = token_with_decimals(&env, 0);
    let (rep, mock, client, freelancer) = mock_rep(&env, &t18, 10 * 10i128.pow(18));

    // 10 tokens at 18 decimals.
    rep.submit(&client, &freelancer, &0, &5);
    let w18 = rep.get_aggregate(&freelancer).weight;

    // 10 tokens at 7 decimals (e.g. USDC).
    mock.set_token(&t7);
    mock.set_total_amount(&(10 * 10i128.pow(7)));
    rep.submit(&client, &freelancer, &1, &5);
    let w7 = rep.get_aggregate(&freelancer).weight - w18;

    // 10 tokens at 0 decimals.
    mock.set_token(&t0);
    mock.set_total_amount(&10);
    rep.submit(&client, &freelancer, &2, &5);
    let w0 = rep.get_aggregate(&freelancer).weight - w18 - w7;

    assert_eq!(w18, 10 * 10u64.pow(7));
    assert_eq!(w7, w18);
    assert_eq!(w0, w18);
    assert_eq!(rep.get_aggregate(&freelancer).count, 3);
}

#[test]
fn sub_scale_dust_on_a_high_decimal_token_is_rejected() {
    let env = Env::default();
    let token = token_with_decimals(&env, 18);
    // 10^10 base units = 10^-8 tokens, below the 10^-7 weight resolution.
    let (rep, _, client, freelancer) = mock_rep(&env, &token, 10i128.pow(10));

    let res = rep.try_submit(&client, &freelancer, &0, &5);
    assert!(matches!(res, Err(Ok(ReputationError::ZeroWeight))));
    assert!(matches!(
        rep.try_get_rating(&client, &0),
        Err(Ok(ReputationError::NotFound))
    ));
    let agg = rep.get_aggregate(&freelancer);
    assert_eq!(agg.count, 0);
    assert_eq!(agg.weight, 0);
}

#[test]
fn dust_boundary_is_rejected_below_and_counted_at_the_minimum_weight() {
    let env = Env::default();
    // 18 decimals: the smallest countable job is 10^11 base units (weight 1).
    let t18 = token_with_decimals(&env, 18);
    let (rep, mock, client, freelancer) = mock_rep(&env, &t18, 10i128.pow(11) - 1);

    let res = rep.try_submit(&client, &freelancer, &0, &5);
    assert!(matches!(res, Err(Ok(ReputationError::ZeroWeight))));

    mock.set_total_amount(&10i128.pow(11));
    rep.submit(&client, &freelancer, &1, &5);
    assert_eq!(rep.get_aggregate(&freelancer).weight, 1);

    // 7 and 0 decimals never truncate: the smallest positive amount counts.
    let t7 = token_with_decimals(&env, 7);
    mock.set_token(&t7);
    mock.set_total_amount(&1);
    rep.submit(&client, &freelancer, &2, &5);
    let t0 = token_with_decimals(&env, 0);
    mock.set_token(&t0);
    rep.submit(&client, &freelancer, &3, &5);
    let agg = rep.get_aggregate(&freelancer);
    assert_eq!(agg.count, 3);
    assert_eq!(agg.weight, 1 + 1 + 10u64.pow(7));
}

#[test]
fn aggregate_overflow_is_an_error_and_leaves_storage_unchanged() {
    let env = Env::default();
    let token = token_with_decimals(&env, 7);
    // weight 10^19 < u64::MAX (~1.8e19), but score 5 * 10^19 overflows.
    let (rep, mock, client, freelancer) = mock_rep(&env, &token, 10i128.pow(19));

    let res = rep.try_submit(&client, &freelancer, &0, &5);
    assert!(matches!(res, Err(Ok(ReputationError::Overflow))));
    assert!(matches!(
        rep.try_get_rating(&client, &0),
        Err(Ok(ReputationError::NotFound))
    ));
    assert_eq!(rep.get_aggregate(&freelancer).count, 0);

    // Score 1 fits once; a second 10^19 weight overflows the total instead of
    // clamping it.
    rep.submit(&client, &freelancer, &1, &1);
    let before = rep.get_aggregate(&freelancer);
    assert_eq!(before.total_score, 10u64.pow(19));
    mock.set_total_amount(&10i128.pow(19));
    let res = rep.try_submit(&client, &freelancer, &2, &1);
    assert!(matches!(res, Err(Ok(ReputationError::Overflow))));
    assert_eq!(rep.get_aggregate(&freelancer), before);
    assert!(matches!(
        rep.try_get_rating(&client, &2),
        Err(Ok(ReputationError::NotFound))
    ));
}

// ---------------------------------------------------------------------------
// persistent entry TTL and archival behavior
// ---------------------------------------------------------------------------
// The test host restores/keeps expired persistent entries rather than evicting
// them, so actual archival is simulated by removing a persistent key. TTL
// refresh itself is tested by advancing the ledger sequence until an entry is
// below the refresh threshold but still live (the same approach as escrow's
// dispute-deadline TTL tests).

/// TTL of `key` in the reputation contract's persistent storage.
fn persistent_ttl(f: &Fx, key: &DataKey) -> u32 {
    f.env
        .as_contract(&f.reputation, || f.env.storage().persistent().get_ttl(key))
}

/// Move the ledger forward until `key`'s TTL sits below the refresh threshold,
/// leaving it still live. Returns the reduced TTL.
fn age_below_ttl_threshold(f: &Fx, key: &DataKey) -> u32 {
    let ttl = persistent_ttl(f, key);
    assert!(ttl > TTL_THRESHOLD, "entry should start with TTL headroom");
    let seq = f.env.ledger().sequence();
    f.env
        .ledger()
        .set_sequence_number(seq + (ttl - TTL_THRESHOLD) + 1);
    let low = persistent_ttl(f, key);
    assert!(low < TTL_THRESHOLD, "entry should now need a refresh");
    low
}

/// Simulate an archived/missing persistent entry.
fn remove_persistent(f: &Fx, key: &DataKey) {
    f.env
        .as_contract(&f.reputation, || f.env.storage().persistent().remove(key));
}

fn assert_ttl_refreshed(renewed: u32, previous: u32) {
    assert!(
        renewed > previous,
        "read/write should extend the TTL, not leave it stale"
    );
    assert!(renewed >= TTL_THRESHOLD);
    assert!(renewed <= TTL_EXTEND_TO);
}

#[test]
fn submit_sets_ttl_on_rating_counted_and_aggregate() {
    let f = setup();
    let escrow_id = f.completed();
    f.rep_client()
        .submit(&f.client, &f.freelancer, &escrow_id, &5);

    let keys = [
        DataKey::Rating(f.client.clone(), escrow_id),
        DataKey::RatingCounted(f.freelancer.clone(), f.client.clone(), escrow_id),
        DataKey::Aggregate(f.freelancer.clone()),
    ];
    for key in keys.iter() {
        let ttl = persistent_ttl(&f, key);
        assert!(
            ttl >= TTL_THRESHOLD,
            "entry must live past the refresh threshold"
        );
        assert!(ttl <= TTL_EXTEND_TO);
    }
}

#[test]
fn get_rating_extends_rating_ttl_when_read_below_threshold() {
    let f = setup();
    let escrow_id = f.completed();
    f.rep_client()
        .submit(&f.client, &f.freelancer, &escrow_id, &5);
    let key = DataKey::Rating(f.client.clone(), escrow_id);

    let low = age_below_ttl_threshold(&f, &key);
    let rating = f.rep_client().get_rating(&f.client, &escrow_id);
    assert_eq!(rating.score, 5);
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn get_rating_extends_rating_counted_ttl_when_read_below_threshold() {
    let f = setup();
    let escrow_id = f.completed();
    f.rep_client()
        .submit(&f.client, &f.freelancer, &escrow_id, &5);
    let key = DataKey::RatingCounted(f.freelancer.clone(), f.client.clone(), escrow_id);

    let low = age_below_ttl_threshold(&f, &key);
    f.rep_client().get_rating(&f.client, &escrow_id);
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn get_aggregate_extends_aggregate_ttl_when_read_below_threshold() {
    let f = setup();
    let escrow_id = f.completed();
    f.rep_client()
        .submit(&f.client, &f.freelancer, &escrow_id, &5);
    let key = DataKey::Aggregate(f.freelancer.clone());

    let low = age_below_ttl_threshold(&f, &key);
    let aggregate = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(aggregate.count, 1);
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn duplicate_submit_is_rejected_below_ttl_threshold_and_read_refreshes_rating() {
    let f = setup();
    let escrow_id = f.completed();
    f.rep_client()
        .submit(&f.client, &f.freelancer, &escrow_id, &5);
    let key = DataKey::Rating(f.client.clone(), escrow_id);
    let low = age_below_ttl_threshold(&f, &key);

    // The duplicate guard still sees the live rating below the refresh
    // threshold. The failed call rolls back, so its TTL is unchanged.
    let res = f
        .rep_client()
        .try_submit(&f.client, &f.freelancer, &escrow_id, &5);
    assert!(matches!(res, Err(Ok(ReputationError::AlreadyRated))));
    assert_eq!(persistent_ttl(&f, &key), low);
    assert_eq!(f.rep_client().get_aggregate(&f.freelancer).count, 1);

    // A successful rating read refreshes the raw entry.
    assert_eq!(f.rep_client().get_rating(&f.client, &escrow_id).score, 5);
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn resubmit_after_rating_archives_restores_rating_without_double_counting() {
    let f = setup();
    let escrow_id = f.completed();
    f.rep_client()
        .submit(&f.client, &f.freelancer, &escrow_id, &5);
    let before = f.rep_client().get_aggregate(&f.freelancer);

    let rating_key = DataKey::Rating(f.client.clone(), escrow_id);
    let counted_key = DataKey::RatingCounted(f.freelancer.clone(), f.client.clone(), escrow_id);
    let aggregate_key = DataKey::Aggregate(f.freelancer.clone());

    // Simulate the raw Rating archiving while the counted marker survives.
    remove_persistent(&f, &rating_key);
    let low = age_below_ttl_threshold(&f, &counted_key);
    f.rep_client()
        .submit(&f.client, &f.freelancer, &escrow_id, &4);

    // The raw rating is restored, but the surviving counted marker prevents a
    // second aggregate increment.
    assert_eq!(f.rep_client().get_rating(&f.client, &escrow_id).score, 4);
    let after = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(after.count, before.count);
    assert_eq!(after.weight, before.weight);
    assert_eq!(after.total_score, before.total_score);

    // Both existing entries were refreshed on the write/read path.
    assert_ttl_refreshed(persistent_ttl(&f, &counted_key), low);
    assert!(persistent_ttl(&f, &aggregate_key) >= TTL_THRESHOLD);
}

#[test]
fn archived_entries_return_empty_or_not_found_without_panicking() {
    let f = setup();
    let escrow_id = f.completed();
    f.rep_client()
        .submit(&f.client, &f.freelancer, &escrow_id, &5);

    let rating_key = DataKey::Rating(f.client.clone(), escrow_id);
    let aggregate_key = DataKey::Aggregate(f.freelancer.clone());
    remove_persistent(&f, &rating_key);
    remove_persistent(&f, &aggregate_key);

    let res = f.rep_client().try_get_rating(&f.client, &escrow_id);
    assert!(matches!(res, Err(Ok(ReputationError::NotFound))));

    let aggregate = f.rep_client().get_aggregate(&f.freelancer);
    assert_eq!(aggregate.count, 0);
    assert_eq!(aggregate.weight, 0);
    assert_eq!(aggregate.total_score, 0);

    // An unknown address/escrow also returns the zero aggregate / NotFound.
    let nobody = Address::generate(&f.env);
    assert_eq!(f.rep_client().get_aggregate(&nobody).count, 0);
    let res = f.rep_client().try_get_rating(&f.client, &999);
    assert!(matches!(res, Err(Ok(ReputationError::NotFound))));
}

#[test]
fn token_without_decimals_is_rejected() {
    let env = Env::default();
    // Not a deployed contract, so `decimals()` cannot be read.
    let token = Address::generate(&env);
    let (rep, _, client, freelancer) = mock_rep(&env, &token, 1_000);

    let res = rep.try_submit(&client, &freelancer, &0, &5);
    assert!(matches!(
        res,
        Err(Ok(ReputationError::TokenDecimalsUnavailable))
    ));
}

#[test]
fn set_code_before_init_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let reputation = env.register(ReputationContract, (Address::generate(&env),));
    let hash = BytesN::from_array(&env, &[7u8; 32]);
    let res = ReputationContractClient::new(&env, &reputation).try_set_code(&hash);
    assert!(matches!(res, Err(Ok(ReputationError::NotInitialized))));
}

#[test]
#[should_panic]
fn set_code_requires_admin_auth() {
    let f = setup();
    f.env.set_auths(&[]);
    ReputationContractClient::new(&f.env, &f.reputation)
        .set_code(&BytesN::from_array(&f.env, &[7u8; 32]));
}
