'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('les comptes, sessions et scripts restent présents après réouverture de SQLite', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lunaria-db-test-'));
  const databasePath = path.join(directory, 'lunaria.db');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const runNode = source => {
    const result = spawnSync(process.execPath, ['-e', source], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        DB_PATH: databasePath,
        OWNER_PASSWORD: 'TestOwnerPassword1!'
      }
    });
    assert.equal(result.status, 0, result.stderr || result.stdout || 'Le processus SQLite a échoué.');
    return result.stdout.trim();
  };

  runNode(`
    const { db, hashPassword } = require('./db');
    const salt = 'regression-test-salt';
    const inserted = db.prepare(
      'INSERT INTO users(name,handle,email,salt,hash) VALUES(?,?,?,?,?)'
    ).run('persisted_test', 'persisted_test', null, salt, hashPassword('TestPassword1!', salt));
    db.prepare(
      'INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)'
    ).run('regression-session-hash', inserted.lastInsertRowid, 1000, 9999999999999);
    db.prepare(
      'INSERT INTO scripts(author_id,title,description,type,content) VALUES(?,?,?,?,?)'
    ).run(inserted.lastInsertRowid, 'Regression script', 'Test fixture', 'bot', '{}');
    db.close();
  `);

  const state = JSON.parse(runNode(`
    const { db } = require('./db');
    const user = db.prepare("SELECT id,name FROM users WHERE name = ?").get('persisted_test');
    const session = db.prepare("SELECT user_id FROM sessions WHERE token_hash = ?").get('regression-session-hash');
    const script = db.prepare("SELECT author_id,title FROM scripts WHERE title = ?").get('Regression script');
    const integrity = db.pragma('integrity_check');
    const foreignKeys = db.pragma('foreign_key_check');
    console.log(JSON.stringify({ user, session, script, integrity, foreignKeys }));
    db.close();
  `));

  assert.equal(state.user?.name, 'persisted_test');
  assert.equal(state.session?.user_id, state.user.id);
  assert.equal(state.script?.author_id, state.user.id);
  assert.equal(state.integrity[0]?.integrity_check, 'ok');
  assert.deepEqual(state.foreignKeys, []);
});
