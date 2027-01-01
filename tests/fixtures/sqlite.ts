/** Test databases are thrown away, so their commits need not wait for the disk. */
import { DatabaseSync } from 'node:sqlite'

const { exec, prepare } = DatabaseSync.prototype
const relaxed = new WeakSet<DatabaseSync>()
const relax = (db: DatabaseSync) => { if (!relaxed.has(db)) { relaxed.add(db); exec.call(db, 'PRAGMA synchronous=OFF') } }
DatabaseSync.prototype.exec = function (sql) { relax(this); exec.call(this, sql.replace('synchronous=FULL', 'synchronous=OFF')) }
DatabaseSync.prototype.prepare = function (...args) { relax(this); return prepare.apply(this, args) }
