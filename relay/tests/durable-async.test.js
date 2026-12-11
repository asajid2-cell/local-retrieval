'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { durableJsonWriteAsync } = require('../durable-state');

function tempFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-durable-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file: path.join(root, 'state.json') };
}

test('async durable write preserves the previous value on pre-commit failures', async t => {
  const { root, file } = tempFile(t);
  const original = Buffer.from(JSON.stringify({ version: 1 }));
  fs.writeFileSync(file, original);

  for (const failedStage of ['beforeWrite', 'beforeFileFsync', 'beforeReplace']) {
    await assert.rejects(
      () => durableJsonWriteAsync(file, { version: 2 }, {
        fault(stage) { if (stage === failedStage) throw new Error(`injected ${stage}`); },
      }),
      new RegExp(`injected ${failedStage}`),
    );
    assert.deepEqual(fs.readFileSync(file), original, `${failedStage} changed the accepted state`);
    assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
  }
});

test('async durable write keeps the sync retry and backup-recovery contract', async t => {
  const { file } = tempFile(t);
  fs.writeFileSync(file, JSON.stringify({ version: 1 }));

  // A failure after the rename but before the directory fsync is COMMITTED: the write retries and succeeds.
  await durableJsonWriteAsync(file, { version: 2 }, {
    fault(stage) { if (stage === 'beforeDirectoryFsync') throw new Error('injected directory fsync'); },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')), { version: 1 });

  // A read-back that does not match the bytes is COMMITTED=false + MISMATCH: the primary is restored from
  // the good backup, the error is classified (so recordPersistenceFailure can latch), and it is thrown.
  let caught = null;
  try {
    await durableJsonWriteAsync(file, { version: 3 }, {
      fault(stage) { if (stage === 'beforeReadback') fs.writeFileSync(file, '{"version":999}'); },
    });
  } catch (error) { caught = error; }
  assert.ok(caught, 'a mismatched read-back must fail the write');
  assert.match(String(caught.message), /committed state did not read back identically/);
  assert.equal(caught.replaced, true);
  assert.equal(caught.mismatch, true);
  assert.equal(caught.committed, false);
  assert.equal(caught.recovered, true, 'the primary must be restored from the .bak');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 2 },
    'the mismatched primary must not be left in place');
  assert.deepEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')), { version: 2 });
});
