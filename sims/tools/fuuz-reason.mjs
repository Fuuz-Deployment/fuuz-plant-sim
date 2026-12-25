/*
 * fuuz-reason.mjs: the reason a Fuuz flow's tryCatch node went to its catch branch.
 * The branch gets the data the flow stopped at; the error itself is in $state.lastError.
 */
/* a JSONata expression: the error's message, or `otherwise` when there is none */
export const reason = otherwise => `($type($state.lastError.message) = "string" ? $state.lastError.message : ${JSON.stringify(otherwise)})`;
