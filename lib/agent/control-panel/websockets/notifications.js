// @ts-check
/**
 * WebSocket Notifications Module
 * Handles sending status and action notifications.
 */

const { v4: uuidv4 } = require('uuid');
const constants = require('./constants');
const { isConnectionReady } = require('./utils');

/**
 * Send device status notification.
 * @param {WebSocket} ws - WebSocket instance
 * @param {Object} status - Status data to send
 * @param {Object} logger - Logger instance
 */
exports.notifyStatus = (ws, status, logger) => {
  const data = {
    id: uuidv4(),
    type: 'device_status',
    time: new Date().toISOString(),
    body: status,
  };
  if (!isConnectionReady(ws)) return;
  logger.debug("Sending device's status information");
  try {
    ws.send(JSON.stringify(data));
  } catch (ex) {
    logger.error(`error at notify_status: ${ex}`);
  }
};

/**
 * Send action notification.
 * @param {Object} context - Context with dependencies
 * @param {WebSocket} context.ws - WebSocket instance
 * @param {Object} context.storage - Storage module
 * @param {Object} context.responseQueue - Response queue module
 * @param {Object} context.logger - Logger instance
 * @param {Object} params - Action parameters
 * @param {string} params.status - Action status
 * @param {string} params.id - Action ID
 * @param {string} params.action - Action name
 * @param {Object} params.opts - Options
 * @param {Error & { code?: number }} params.err - Error if any
 * @param {Object} params.out - Output data
 * @param {string} params.time - Timestamp
 * @param {string} params.respId - Response ID
 * @param {number} params.retries - Retry count
 * @param {boolean} params.fromWithin - Whether called from retry loop
 */
exports.notifyAction = (context, params) => {
  const { ws, storage, responseQueue, logger } = context;
  const {
    status,
    id,
    action,
    opts,
    err,
    out,
    time,
    respId,
    retries = 0,
    fromWithin = false,
  } = params;

  // Early returns for invalid cases
  if (!id || id === 'report' || action === 'triggers'
      || (action === 'factoryreset' && status === 'stopped')) {
    return;
  }

  // Build response object
  /** @type {any} */
  const toSend = {
    reply_id: `${id}`,
    type: 'response',
    body: { command: status, target: action, status },
    retries: retries + 1,
  };

  toSend.time = time || new Date().toISOString();
  if (toSend.time === 'NULL') toSend.time = new Date().toISOString();
  toSend.id = (respId && typeof respId !== 'undefined' && respId !== 'undefined')
    ? respId
    : uuidv4();

  // Handle output data
  if (out) {
    if (action === 'diskencryption') {
      toSend.body.reason = { encryption: out };
    } else if (action === 'factoryreset') {
      toSend.body.reason = { status_code: out.data, status_msg: out.message };
    } else if (action === 'fullwipe') {
      toSend.body.reason = { status_code: out.data, status_msg: out.message };
    } else if (action === 'migrate') {
      toSend.body.reason = out;
    }
  }

  // Handle errors
  if (err) {
    if (action === 'factoryreset') {
      toSend.body.reason = {
        status_code: (err.code) ? err.code : 1,
        status_msg: err.message,
      };
      toSend.body.status = 'stopped';
    } else if (action === 'diskencryption') {
      toSend.body.reason = { encryption: err };
    } else if (action === 'migrate' && typeof err.message === 'string') {
      // The panel only treats a migrate as failed on status "failed"; "stopped"
      // with an object reason is a launched migration.
      toSend.body.reason = err.message;
      toSend.body.command = 'failed';
      toSend.body.status = 'failed';
    } else {
      toSend.body.reason = err.message;
    }
  }

  // Special handling for fullwipe actions
  if (action === 'fullwipe' || action === 'fullwipewindows') {
    if (err) {
      toSend.body = {
        command: toSend.body.command,
        status: 'stopped',
        reason: {
          status_code: (err.code) ? err.code : 1,
          status_msg: err.message,
        },
      };
    }
    if (opts) toSend.body.target = opts.target;
  }

  // Queue management
  const queuedResponse = responseQueue.findInQueue(toSend.id);
  let shouldSend = false;

  if (!queuedResponse) {
    let optsTarget = opts ? opts.target : null;
    optsTarget = optsTarget || null;
    toSend.sent = false;
    storage.do('set', {
      type: 'responses',
      id: toSend.id,
      data: {
        status: toSend.body.status,
        // Error#message is not enumerable (JSON.stringify(err) is '{}'): store it
        // explicitly, a retry after a restart rebuilds the reason from it. The
        // responses table has no reason column.
        error: err ? JSON.stringify({ message: err.message, code: err.code }) : null,
        out: out ? JSON.stringify(out) : null,
        opts: optsTarget,
        action,
        time: toSend.time,
        retries: toSend.retries,
        action_id: toSend.reply_id,
      },
    }, (errSet) => {
      if (errSet && Object.keys(errSet).length > 0) {
        logger.error(`Error storing the response: ${errSet}`);
      }
    });
    if (fromWithin) {
      responseQueue.addToMarkedToBePushed(toSend);
    } else {
      responseQueue.addToQueue(toSend);
    }
    shouldSend = true;
  } else {
    // Always retry — server deduplicates by reply_id. A retry carries no err
    // or out (status comes from the queued body), so keep the reason built
    // the first time.
    const queuedReason = queuedResponse.body ? queuedResponse.body.reason : undefined;
    if (toSend.body.reason === undefined && queuedReason !== undefined) {
      toSend.body.reason = queuedReason;
    }
    shouldSend = true;
    toSend.sent = false;
  }

  // Send if connection is ready and not sent yet
  if (!shouldSend || !isConnectionReady(ws)) return;
  try {
    ws.send(JSON.stringify(toSend));

    // Mark as sent
    toSend.sent = true;
    if (queuedResponse) {
      queuedResponse.sent = true;
    }
  } catch (ex) {
    logger.error(`error at notify_action: ${ex}`);
  }
};
