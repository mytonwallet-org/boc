// Operation codes of public TON contracts. The pool and controller codes are those of
// ton-blockchain/liquid-staking-contract, the multisig ones of ton-blockchain/multisig-contract-v2.
export const Op = {
  controller: {
    top_up: 0xd372158c, update_validator_hash: 0xf0fd2250, approve: 0x7b4b42e6, disapprove: 0xe8a0abfe, recover_stake: 0xeb373a05,
    credit: 0x1690c604, withdraw_validator: 0x8efed779, return_unused_loan: 0xed7378a6, send_request_loan: 0x6335b11a,
  },
  elector: {
    new_stake: 0x4e73744b, new_stake_ok: 0xf374484c, new_stake_error: 0xee6f454c, recover_stake: 0x47657424, recover_stake_ok: 0xf96f7324,
    recover_stake_error: 0xfffffffe,
  },
  pool: {
    request_loan: 0xe642c965, loan_repayment: 0xdfdca27b, deposit: 0x47d54391, withdraw: 0x319b0cdc, withdrawal: 0x0a77535c,
    deploy_controller: 0xb27edcad, touch: 0x4bc7c2df, donate: 0x73affe21,
  },
  governor: {
    set_sudoer: 0x79e7c016, prepare_governance_migration: 0x9971881c, set_roles: 0x5e517f36, unhalt: 0x7247e7a5,
    return_available_funds: 0x55c26cd5, set_deposit_settings: 0x9bf5561c, set_governance_fee: 0x2aaa96a0,
  },
  sudo: { send_message: 0x270695fb, upgrade: 0x96e7f528 },
  halter: { halt: 0x139a1b4e },
  interestManager: { set_interest: 0xc9f04485, operation_fee: 0x54d37487, request_notification: 0xb1ebae06, stats: 0xc1344900 },
  jetton: {
    excesses: 0xd53276db, internal_transfer: 0x178d4519, transfer_notification: 0x7362d09c, burn: 0x595f07bc, burn_notification: 0x7bdd97de,
    withdraw_tons: 0x6d8e5e3c, withdraw_jettons: 0x768a50b2, provide_wallet_address: 0x2c76b973, take_wallet_address: 0xd1735400,
    change_content: 0x5773d1f5,
  },
  payout: { init: 0xf5aa8943, mint: 0x1674b0a0, start_distribution: 0x1140a64f, distributed_asset: 0xdb3b8abd },
  nft: { ownership_assigned: 0x05138d91 },
} as const;

export const MultisigV2Op = {
  new_order: 0xf718510f,
  execute: 0x75097f5d,
  init: 0x9c73fba2,
  approve: 0xa762230f,
  actions: { send_message: 0xf1381e5b, update_multisig_params: 0x1d0cfbd3 },
} as const;

// A multisig v1 refuses a new query in the last hour before it expires.
export const V1_NEW_QUERY_CUTOFF = 3600;
