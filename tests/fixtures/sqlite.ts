/** Test databases are thrown away, so their commits need not wait for the disk. */
import { DatabaseSync } from 'node:sqlite'

const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (sql) { return exec.call(this, sql.replace('synchronous=FULL', 'synchronous=OFF')) }
