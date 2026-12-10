// @ts-check
/**
 * Response Queue Module
 * Manages the queue of responses waiting to be sent/acknowledged.
 */

// State
let responsesQueue = [];
let markedToBePushed = [];

/**
 * Get current response queue.
 * @returns {Array} - Response queue array
 */
exports.getQueue = () => responsesQueue;

/**
 * Set response queue (for backward compatibility).
 * @param {Array} queue - New queue array
 */
exports.setQueue = (queue) => {
  responsesQueue = queue;
};

/**
 * Add response to queue.
 * @param {Object} response - Response object to add
 */
exports.addToQueue = (response) => {
  responsesQueue.push(response);
};

/**
 * Remove response from queue by ID.
 * @param {string} id - Response ID to remove
 */
exports.removeFromQueue = (id) => {
  responsesQueue = responsesQueue.filter((x) => x.id !== id);
};

/**
 * Find response in queue by ID.
 * @param {string} id - Response ID to find
 * @returns {Object|undefined} - Found response or undefined
 */
exports.findInQueue = (id) => responsesQueue.find((x) => x.id === id);

/**
 * Get marked to be pushed array.
 * @returns {Array}
 */
exports.getMarkedToBePushed = () => markedToBePushed;

/**
 * Reset marked to be pushed array.
 */
exports.resetMarkedToBePushed = () => {
  markedToBePushed = [];
};

/**
 * Add to marked to be pushed.
 * @param {Object} item - Item to add
 */
exports.addToMarkedToBePushed = (item) => {
  markedToBePushed.push(item);
};

/**
 * Merge marked items into main queue.
 */
exports.mergeMarkedToQueue = () => {
  responsesQueue = [...responsesQueue, ...markedToBePushed];
};

/**
 * Retry all queued responses.
 * @param {Function} notifyActionFn - Function to call for each response
 */
exports.retryQueuedResponses = (notifyActionFn) => {
  // First, move markedToBePushed items to the queue
  if (markedToBePushed.length > 0) {
    responsesQueue = [...responsesQueue, ...markedToBePushed];
    markedToBePushed = [];
  }

  if (responsesQueue.length === 0) return;

  responsesQueue.forEach((respQueued) => {
    notifyActionFn(
      respQueued.body.status,
      respQueued.reply_id,
      respQueued.body.target,
      respQueued.opts ? respQueued.opts : null,
      respQueued.error ? respQueued.error : null,
      respQueued.out ? respQueued.out : null,
      respQueued.time ? respQueued.time : null,
      respQueued.id ? respQueued.id : null,
      respQueued.retries ? respQueued.retries : null,
      true,
    );
  });
};

/**
 * Parses a value (reason or out) stored as JSON in the responses table.
 * @param {string|null|undefined} stored
 * @returns {any} the value, or undefined when absent or unparsable
 */
const parseStored = (stored) => {
  if (!stored) return undefined;
  try {
    return JSON.parse(stored);
  } catch (e) {
    return undefined;
  }
};

/**
 * Rebuilds the error stored for a response. The responses table writes a null
 * error as the text 'null', and older rows hold '{}' (a stringified Error, whose
 * message is not enumerable): neither is an error a retry can report.
 * @param {string|null|undefined} stored
 * @returns {{ message: string, code?: any }|null}
 */
const parseStoredError = (stored) => {
  const parsed = parseStored(stored);
  if (!parsed || typeof parsed !== 'object' || typeof parsed.message !== 'string') return null;
  return parsed;
};

/**
 * Load responses from storage into queue, discarding entries older than MAX_RESPONSE_AGE.
 * @param {any} storage - Storage module
 * @param {any} constants - Constants module (for MAX_RESPONSE_AGE)
 * @param {Function} cb - Callback(err, actions)
 */
exports.loadFromStorage = (storage, constants, cb) => {
  storage.do('all', { type: 'responses' }, (err, actions) => {
    if (!actions || typeof actions === 'undefined') return cb(null, null);
    if (actions.length === 0 || err) return cb(err, []);

    const now = Date.now();
    const maxAge = constants.MAX_RESPONSE_AGE;

    const toLoad = Array.isArray(actions) ? actions : [actions];

    toLoad.forEach((element) => {
      const age = now - new Date(element.time).getTime();
      // An unparsable time (NaN) is never loaded below: drop that row too.
      if (!(age <= maxAge)) {
        storage.do('del', { type: 'responses', id: element.id });
      }
    });

    responsesQueue = toLoad
      .filter((element) => now - new Date(element.time).getTime() <= maxAge)
      .map((element) => ({
        reply_id: `${element.action_id}`,
        type: 'response',
        // The retry rebuilds the reason from out and error (no reason column).
        out: parseStored(element.out),
        error: parseStoredError(element.error),
        // Only the target is stored (as text, 'null' when absent): rebuild the
        // object notifyAction reads it from.
        opts: element.opts && element.opts !== 'null' ? { target: element.opts } : null,
        body: { command: element.status, target: element.action, status: element.status },
        id: element.id,
        time: element.time,
        retries: element.retries,
      }));

    return cb(null, responsesQueue);
  });
};

/**
 * Clear the response queue.
 */
exports.clearQueue = () => {
  responsesQueue = [];
  markedToBePushed = [];
};
