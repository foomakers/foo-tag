import { describeStorageContract } from '@learnn/shared/storage/contract'
import { openSqliteStorage } from './storage.js'

describeStorageContract(() => openSqliteStorage())
