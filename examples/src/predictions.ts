import { createOort } from 'oortmem';

// The whole loop, as a review app runs it. A person decides through this handle, so it has the
// expert role. The model's code gets only `agent`.
await using review = await createOort({
  mode: 'local',
  judge: { role: 'expert', operator: 'review-app' },
});
const agent = review.scoped({ judgeRole: 'agent' });

// What Ada can answer. (`verdicts` in apply, `recorded` and `changed` are newer than 0.12.0.)
const verdicts = ['approved', 'rejected', 'escalate'];

// 1. Teach it decisions you already have. With `ref`, running this again records nothing twice.
for (const [ref, subject] of [
  ['post-1', 'Post claims a miracle cure for colds'],
  ['post-2', 'Post claims a herbal cure for colds'],
] as const) {
  await review.judge.record({
    ref,
    subject,
    verdict: 'rejected',
    verdicts,
    reason: 'A medical claim with no source.',
    domain: 'content',
    by: 'ada',
  });
}

// 2. Ask how she would decide a new post. The answer is kept as a prediction.
const r = await agent.judge.apply(
  { ref: 'post-3', summary: 'Satire post about a miracle cure for colds', domain: 'content' },
  { verdicts },
);
if (r.predictionId === undefined) throw new Error(`not kept: ${r.notKept}`);

// 3. Your screen shows her the post, the prediction and its precedents. Record what she decides,
// in her words. If the answer is lost, send the same again: it is recorded once.
const decision = { verdict: 'approved', reason: 'Satire, clearly labelled as parody.', by: 'ada' };
const first = await review.judge.resolve(r.predictionId, decision);
const again = await review.judge.resolve(r.predictionId, decision);
console.log(first.recorded, first.changed, again.changed); // true true false

// 4. The next post like it cites her decision.
const next = await agent.judge.apply(
  { ref: 'post-4', summary: 'Satire post about a herbal cure for colds', domain: 'content' },
  { verdicts },
);
console.log(next.precedents.some((p) => p.id === first.judgment?.id)); // true

// 5. Measure how often the predictions were right.
const live = await review.judge.evalLive({ domain: 'content' });
console.log(live.resolved, live.pending); // 1 1
