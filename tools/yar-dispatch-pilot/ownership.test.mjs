import assert from 'node:assert/strict';
import test from 'node:test';

const ready = '10039';
const inProgress = '3';
const first = 'PILOT-A';
const second = 'PILOT-B';
const primaryKey = 'TRAINING-1';
const independentKey = 'TRAINING-2';

function latestChange(snapshot) {
  const { statusBefore, statusAfter, pages } = snapshot;
  if (statusBefore !== statusAfter || pages.length === 0) return null;

  const total = pages[0].total;
  const seen = new Set();
  let offset = 0;
  let latest = null;
  for (const [index, page] of pages.entries()) {
    const last = index === pages.length - 1;
    if (page.startAt !== offset || page.total !== total || page.isLast !== last) return null;
    for (const entry of page.values) {
      if (!entry.id || seen.has(entry.id)) return null;
      seen.add(entry.id);
      const change = entry.items.find(item => item.field === 'status' && item.from !== item.to);
      if (change) latest = { ...change, runId: entry.historyMetadata?.extraData?.runId };
    }
    offset += page.values.length;
  }

  return offset === total && latest?.to === statusAfter ? latest : null;
}

function owns(snapshot, runId) {
  const change = latestChange(snapshot);
  return Boolean(runId && change?.from === ready && change.to === inProgress && change.runId === runId);
}

// The fixture is local. Its writes model separate Jira and destination operations.
class TrainingFixture {
  cards = new Map([
    [primaryKey, { status: ready, history: [] }],
    [independentKey, { status: ready, history: [] }],
  ]);
  results = new Map();
  artifacts = new Map();
  confirmations = new Map();

  snapshot(key) {
    const { status, history } = this.cards.get(key);
    const pages = [];
    for (let offset = 0; offset < history.length || offset === 0; offset += 2) {
      pages.push({
        startAt: offset,
        total: history.length,
        isLast: offset + 2 >= history.length,
        values: history.slice(offset, offset + 2),
      });
    }
    return structuredClone({ statusBefore: status, statusAfter: status, pages });
  }

  transition(key, to, runId, { loseResponse = false } = {}) {
    const card = this.cards.get(key);
    card.history.push({
      id: String(card.history.length + 1),
      historyMetadata: { extraData: { runId } },
      items: [{ field: 'status', from: card.status, to }],
    });
    card.status = to;
    if (loseResponse) throw Error('response lost');
  }

  recover(key, previousRun, nextRun) {
    const confirmation = this.confirmations.get(key);
    if (confirmation?.runId !== previousRun || confirmation.state !== 'stopped' ||
        !confirmation.writesSettled || !confirmation.resultChecked ||
        !owns(this.snapshot(key), previousRun)) return false;
    this.transition(key, ready);
    this.transition(key, inProgress, nextRun);
    return owns(this.snapshot(key), nextRun);
  }

  publish(key, runId, stage, version, { loseResponse = false, unknown = false } = {}) {
    const id = JSON.stringify([key, stage, version]);
    if (!owns(this.snapshot(key), runId) || unknown) return 'wait';
    if (this.results.has(id)) return 'already delivered';

    if (!this.artifacts.has(id)) {
      if (!owns(this.snapshot(key), runId)) return 'wait';
      this.artifacts.set(id, 'training artifact');
    }
    if (!owns(this.snapshot(key), runId)) return 'wait';
    this.results.set(id, this.artifacts.get(id));
    if (loseResponse) throw Error('response lost');
    return 'delivered';
  }
}

test('one Ready card, two attempts with successful responses and one owner', () => {
  const fixture = new TrainingFixture();
  assert.equal(fixture.snapshot(primaryKey).statusAfter, ready);
  assert.equal(fixture.snapshot(primaryKey).statusAfter, ready);
  fixture.transition(primaryKey, inProgress, first);
  fixture.transition(primaryKey, inProgress, second);
  assert.equal(owns(fixture.snapshot(primaryKey), first), true);
  assert.equal(owns(fixture.snapshot(primaryKey), second), false);
  assert.equal(fixture.publish(primaryKey, second, 'PR', 'v1'), 'wait');
  assert.equal(fixture.results.size, 0);
});

test('separate Ready cards have independent owners and destinations', () => {
  const fixture = new TrainingFixture();
  fixture.transition(primaryKey, inProgress, first);
  fixture.transition(independentKey, inProgress, second);
  assert.equal(fixture.publish(primaryKey, first, 'PR', 'v1'), 'delivered');
  assert.equal(fixture.publish(independentKey, second, 'PR', 'v1'), 'delivered');
  assert.equal(fixture.results.size, 2);
});

test('a lost transition response is reconciled from Jira before any retry', () => {
  const fixture = new TrainingFixture();
  assert.throws(() => fixture.transition(primaryKey, inProgress, first, { loseResponse: true }), /response lost/);
  assert.equal(owns(fixture.snapshot(primaryKey), first), true);
  assert.equal(fixture.snapshot(primaryKey).pages[0].total, 1);
});

test('lost delivery response is reconciled and each stage and version has its own key', () => {
  const fixture = new TrainingFixture();
  fixture.transition(primaryKey, inProgress, first);
  assert.throws(() => fixture.publish(primaryKey, first, 'PR', 'v1', { loseResponse: true }), /response lost/);
  assert.equal(fixture.publish(primaryKey, first, 'PR', 'v1'), 'already delivered');
  assert.equal(fixture.results.size, 1);
  assert.equal(fixture.artifacts.size, 1);
  assert.equal(fixture.publish(primaryKey, first, 'PR', 'v2'), 'delivered');
  assert.equal(fixture.publish(primaryKey, first, 'review', 'v1'), 'delivered');
  assert.equal(fixture.results.size, 3);
});

test('delivery resumes from an existing artifact and fills only the missing record', () => {
  const fixture = new TrainingFixture();
  fixture.transition(primaryKey, inProgress, first);
  const id = JSON.stringify([primaryKey, 'PR', 'v1']);
  fixture.artifacts.set(id, 'existing verified artifact');
  assert.equal(fixture.publish(primaryKey, first, 'PR', 'v1'), 'delivered');
  assert.equal(fixture.results.get(id), 'existing verified artifact');
  assert.equal(fixture.artifacts.size, 1);
});

test('pagination confirms the complete history and rejects missing, repeated or changing pages', () => {
  const fixture = new TrainingFixture();
  fixture.transition(primaryKey, inProgress, first);
  for (let count = 0; count < 4; count += 1) fixture.transition(primaryKey, inProgress, second);

  const snapshot = fixture.snapshot(primaryKey);
  assert.equal(owns(snapshot, first), true);
  snapshot.pages.splice(1, 1);
  assert.equal(owns(snapshot, first), false);

  const duplicated = fixture.snapshot(primaryKey);
  duplicated.pages[1].values[0].id = duplicated.pages[0].values[0].id;
  assert.equal(owns(duplicated, first), false);

  const changing = fixture.snapshot(primaryKey);
  changing.pages[1].total += 1;
  assert.equal(owns(changing, first), false);
});

test('missing run ID and an inconsistent current status block the recording', () => {
  const fixture = new TrainingFixture();
  fixture.transition(primaryKey, inProgress);
  fixture.transition(primaryKey, inProgress, first);
  assert.equal(owns(fixture.snapshot(primaryKey), first), false);

  const other = new TrainingFixture();
  other.transition(primaryKey, inProgress, first);
  const snapshot = other.snapshot(primaryKey);
  snapshot.statusAfter = ready;
  assert.equal(owns(snapshot, first), false);
});

test('an unknown destination outcome prevents retries and an unknown run prevents recovery', () => {
  const fixture = new TrainingFixture();
  fixture.transition(primaryKey, inProgress, first);
  const snapshot = fixture.snapshot(primaryKey);
  assert.equal(fixture.publish(primaryKey, first, 'PR', 'v1', { unknown: true }), 'wait');
  assert.equal(fixture.results.size, 0);
  assert.equal(fixture.recover(primaryKey, first, second), false);
  assert.deepEqual(fixture.snapshot(primaryKey), snapshot);
});

test('manual recovery rejects the wrong confirmation, then fences out a stale run in preflight', () => {
  const fixture = new TrainingFixture();
  fixture.transition(primaryKey, inProgress, first);
  assert.equal(owns(fixture.snapshot(primaryKey), first), true);
  fixture.confirmations.set(primaryKey, { runId: second, state: 'stopped', writesSettled: true, resultChecked: true });
  assert.equal(fixture.recover(primaryKey, first, second), false);
  fixture.confirmations.set(primaryKey, { runId: first, state: 'stopped', writesSettled: true, resultChecked: false });
  assert.equal(fixture.recover(primaryKey, first, second), false);
  fixture.confirmations.get(primaryKey).resultChecked = true;
  assert.equal(fixture.recover(primaryKey, first, second), true);
  assert.equal(fixture.publish(primaryKey, first, 'PR', 'v1'), 'wait');
  assert.equal(fixture.publish(primaryKey, second, 'PR', 'v1'), 'delivered');
});
