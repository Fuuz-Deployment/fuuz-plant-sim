/*
 * fuuz-reason.mjs: the reason a Fuuz flow's tryCatch node went to its catch branch.
 * The branch gets the data the flow stopped at; the error itself is in $state.lastError.
 * A tryCatch covers the whole route after it, so a poll flow's post has its own (postTry): otherwise a snapshot the
 * ingest server did not take would come back as a machine that did not answer, and be posted again.
 */
/* a JSONata expression: the error's message, or `otherwise` when there is none */
export const reason = otherwise => `($type($state.lastError.message) = "string" ? $state.lastError.message : ${JSON.stringify(otherwise)})`;

/* the nodes between a poll flow's snapshot and its `post` node: link to 'tryPost'; a failed post is logged */
export const postTry = logging => [
  { id: 'tryPost', name: 'Try post', type: 'tryCatch', logging, data: { tryNextNodes: ['post'], catchNextNodes: ['lost'] } },
  { id: 'lost', name: 'Snapshot not posted', type: 'log', logging, data: { messageTransform: `"Snapshot not posted: " & ${reason('the ingest server did not answer')}`,
    level: 'Error', includeContext: false, includePayload: false, nextNodes: [] } }
];
