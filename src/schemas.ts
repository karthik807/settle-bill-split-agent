/**
 * Collection Schemas
 *
 * All collections with columns and RBAC permissions.
 * Single source of truth — imported by both worker and frontend.
 *
 * Add schemas by creating a file in src/schemas/ and importing it here.
 */

import type { CollectionSchema } from 'deepspace/schema'
import { usersSchema } from './schemas/users-schema'
import { settingsSchema } from './schemas/admin-schema'
import {
  billRoomSchemas,
  emailUsageSchema,
  extractionUsageSchema,
  myBillsSchema,
} from './schemas/bill-schemas'

/** Every RecordRoom (main room AND bill rooms) is built with this list. */
export const schemas: CollectionSchema[] = [
  usersSchema,
  settingsSchema,
  myBillsSchema,
  extractionUsageSchema,
  emailUsageSchema,
  ...billRoomSchemas,
]

/** What the browser mounts for the MAIN room. Bill collections are mounted
 *  separately, per bill, in a `bill:<id>` RecordScope. */
export const mainRoomSchemas: CollectionSchema[] = [usersSchema, settingsSchema, myBillsSchema]
