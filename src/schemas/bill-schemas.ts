/**
 * Settle collections.
 *
 * WHERE THEY LIVE
 *  - `bill-*` collections are used inside a per-bill room, `bill:<uuid>`.
 *    (Every RecordRoom gets every schema, so they technically exist in the main
 *    room too, but nothing ever writes them there.)
 *  - `my-bills` and `extraction-usage` are used in the main room `app:<APP_ID>`.
 *
 * WHO CAN WRITE: NOBODY FROM A BROWSER
 * Every role has create/update/delete = false. All writes happen in server
 * actions (src/actions/bill-actions.ts), which run with RBAC off and do their
 * own checks: "is the caller the host?", "is the bill still open?", "is this
 * your own claim?". Schema rules cannot express those (they can't look at
 * another record), so the browser is read-only and the worker decides.
 *
 * WHO CAN READ
 *  - Signed-out visitors ('*' and viewer): nothing.
 *  - Signed-in members: everything in a bill room they connect to. The room id
 *    contains a random UUID made on the server, so "knowing the link" is the
 *    access key. Emails are never stored in bill rooms.
 *  - The app owner gets `admin` in every room; admin is ALSO read-only here, so
 *    even the developer account cannot edit a bill from the browser.
 *
 * MONEY: every *Cents column holds an integer number of cents.
 */

import type { CollectionSchema, RolePermissions } from 'deepspace/schema'

const NONE: RolePermissions = { read: false, create: false, update: false, delete: false }
const READ_ONLY: RolePermissions = { read: true, create: false, update: false, delete: false }

/** Bill-room collections: read-only for signed-in users, invisible otherwise. */
const billRoomPermissions = { '*': NONE, viewer: NONE, member: READ_ONLY, admin: READ_ONLY }

export const BILL_STATUSES = ['draft', 'open', 'needs_fix', 'finalizing', 'finalized'] as const

/** One row per bill room; recordId === billId. */
export const billMetaSchema: CollectionSchema = {
  name: 'bill-meta',
  columns: [
    { name: 'hostId', storage: 'text', interpretation: 'plain', required: true },
    { name: 'hostName', storage: 'text', interpretation: 'plain' },
    { name: 'title', storage: 'text', interpretation: 'plain' },
    { name: 'currency', storage: 'text', interpretation: 'plain' },
    { name: 'status', storage: 'text', interpretation: { kind: 'select', options: [...BILL_STATUSES] } },
    { name: 'taxCents', storage: 'number', interpretation: 'plain' },
    { name: 'feesCents', storage: 'number', interpretation: 'plain' },
    { name: 'discountCents', storage: 'number', interpretation: 'plain' },
    { name: 'printedTipCents', storage: 'number', interpretation: 'plain' },
    { name: 'printedTotalCents', storage: 'number', interpretation: 'plain' },
    /** 'none' | 'percent' | 'amount' */
    { name: 'extraTipMode', storage: 'text', interpretation: 'plain' },
    /** basis points when percent (18% = 1800), cents when amount */
    { name: 'extraTipValue', storage: 'number', interpretation: 'plain' },
    /** Storage key of the receipt photo in the HOST's private folder. */
    { name: 'receiptKey', storage: 'text', interpretation: 'plain' },
    /** { status, model?, warnings?, error?, at } */
    { name: 'extraction', storage: 'text', interpretation: { kind: 'json' } },
    /** Frozen per-person totals written at finalize. */
    { name: 'result', storage: 'text', interpretation: { kind: 'json' } },
    { name: 'finalizedAt', storage: 'number', interpretation: 'plain' },
    /** { [userId]: 'sent' | 'failed' | 'skipped' } */
    { name: 'emailStatus', storage: 'text', interpretation: { kind: 'json' } },
  ],
  permissions: billRoomPermissions,
}

export const billItemsSchema: CollectionSchema = {
  name: 'bill-items',
  columns: [
    { name: 'name', storage: 'text', interpretation: 'plain', required: true },
    { name: 'quantity', storage: 'number', interpretation: 'plain' },
    { name: 'unitPriceCents', storage: 'number', interpretation: 'plain' },
    { name: 'lineTotalCents', storage: 'number', interpretation: 'plain', required: true },
    { name: 'position', storage: 'number', interpretation: 'plain' },
    /** 'llm' | 'host' */
    { name: 'source', storage: 'text', interpretation: 'plain' },
  ],
  permissions: billRoomPermissions,
}

/**
 * One row per (item, person). recordId is `${itemId}:${userId}` AND uniqueOn
 * holds the same pair: two independent guarantees that a person can claim an
 * item at most once. Two DIFFERENT people claiming the same item at the same
 * moment simply create two rows, which is exactly "shared".
 */
export const billClaimsSchema: CollectionSchema = {
  name: 'bill-claims',
  columns: [
    { name: 'itemId', storage: 'text', interpretation: 'plain', required: true },
    { name: 'userId', storage: 'text', interpretation: 'plain', required: true },
  ],
  uniqueOn: ['itemId', 'userId'],
  permissions: billRoomPermissions,
}

/** One row per person in the bill; recordId === userId. */
export const billPeopleSchema: CollectionSchema = {
  name: 'bill-people',
  columns: [
    { name: 'userId', storage: 'text', interpretation: 'plain', required: true },
    { name: 'displayName', storage: 'text', interpretation: 'plain' },
    /** ms epoch. Join order is the money.ts tie-break order. */
    { name: 'joinedAt', storage: 'number', interpretation: 'plain' },
    { name: 'isHost', storage: 'number', interpretation: { kind: 'boolean' } },
  ],
  uniqueOn: ['userId'],
  permissions: billRoomPermissions,
}

/** MAIN room: the host's list of their bills. Written by actions; `own` = createdBy. */
export const myBillsSchema: CollectionSchema = {
  name: 'my-bills',
  columns: [
    { name: 'billId', storage: 'text', interpretation: 'plain', required: true },
    { name: 'title', storage: 'text', interpretation: 'plain' },
    { name: 'status', storage: 'text', interpretation: 'plain' },
  ],
  uniqueOn: ['billId'],
  permissions: {
    '*': NONE,
    viewer: NONE,
    member: { read: 'own', create: false, update: false, delete: false },
    admin: { read: 'own', create: false, update: false, delete: false },
  },
}

/** MAIN room: per-host daily extraction counter (spend cap). Never readable. */
export const extractionUsageSchema: CollectionSchema = {
  name: 'extraction-usage',
  columns: [
    { name: 'userId', storage: 'text', interpretation: 'plain', required: true },
    /** UTC day, YYYY-MM-DD */
    { name: 'day', storage: 'text', interpretation: 'plain', required: true },
    { name: 'count', storage: 'number', interpretation: 'plain' },
  ],
  uniqueOn: ['userId', 'day'],
  permissions: { '*': NONE, viewer: NONE, member: NONE, admin: NONE },
}

/** MAIN room: per-user daily summary-email counter (spend cap). Never readable. */
export const emailUsageSchema: CollectionSchema = {
  name: 'email-usage',
  columns: [
    { name: 'userId', storage: 'text', interpretation: 'plain', required: true },
    { name: 'day', storage: 'text', interpretation: 'plain', required: true },
    { name: 'count', storage: 'number', interpretation: 'plain' },
  ],
  uniqueOn: ['userId', 'day'],
  permissions: { '*': NONE, viewer: NONE, member: NONE, admin: NONE },
}

/** Collections a bill page mounts in its `bill:<id>` RecordScope. */
export const billRoomSchemas: CollectionSchema[] = [
  billMetaSchema,
  billItemsSchema,
  billClaimsSchema,
  billPeopleSchema,
]
