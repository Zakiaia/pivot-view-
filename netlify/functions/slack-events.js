import crypto from 'node:crypto';

const DEFAULT_CHANNEL_ID = 'C0AGJAKHTUL';
const SIGNATURE_VERSION = 'v0';
const MAX_REQUEST_AGE_SECONDS = 60 * 5;

function toUtf8Body(event) {
  if (!event.body) {
    return '';
  }

  return event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
}

function normalizeHeaders(headers = {}) {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
}

function safeCompare(expected, actual) {
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const actualBuffer = Buffer.from(actual, 'utf8');

  if (expectedBuffer.length !== actualBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function verifySlackSignature(headers, rawBody, signingSecret) {
  if (!signingSecret) {
    throw new Error('SLACK_SIGNING_SECRET is required');
  }

  const timestamp = headers['x-slack-request-timestamp'];
  const signature = headers['x-slack-signature'];

  if (!timestamp || !signature) {
    return false;
  }

  const ageSeconds = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (!Number.isFinite(ageSeconds) || ageSeconds > MAX_REQUEST_AGE_SECONDS) {
    return false;
  }

  const baseString = `${SIGNATURE_VERSION}:${timestamp}:${rawBody}`;
  const digest = crypto
    .createHmac('sha256', signingSecret)
    .update(baseString)
    .digest('hex');

  return safeCompare(`${SIGNATURE_VERSION}=${digest}`, signature);
}

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  };
}

function getSiteBaseUrl(event) {
  if (process.env.URL) {
    return process.env.URL;
  }

  if (process.env.DEPLOY_PRIME_URL) {
    return process.env.DEPLOY_PRIME_URL;
  }

  const headers = normalizeHeaders(event.headers);
  const protocol = headers['x-forwarded-proto'] || 'https';
  const host = headers.host;

  if (!host) {
    throw new Error('Unable to determine site URL');
  }

  return `${protocol}://${host}`;
}

async function enqueueBackgroundJob(event, payload) {
  const internalSecret =
    process.env.INTERNAL_TRIGGER_SECRET || process.env.SLACK_SIGNING_SECRET;

  const response = await fetch(
    `${getSiteBaseUrl(event)}/.netlify/functions/slack-process-message-background`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-trigger-secret': internalSecret,
      },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Background trigger failed (${response.status}): ${body}`);
  }
}

export async function handler(event) {
  try {
    const headers = normalizeHeaders(event.headers);
    const rawBody = toUtf8Body(event);

    if (!verifySlackSignature(headers, rawBody, process.env.SLACK_SIGNING_SECRET)) {
      return {
        statusCode: 401,
        body: 'invalid signature',
      };
    }

    const payload = JSON.parse(rawBody || '{}');

    if (payload.type === 'url_verification') {
      return jsonResponse(200, { challenge: payload.challenge });
    }

    if (headers['x-slack-retry-num']) {
      return {
        statusCode: 200,
        body: 'ok',
      };
    }

    if (payload.type !== 'event_callback') {
      return {
        statusCode: 200,
        body: 'ignored',
      };
    }

    const slackEvent = payload.event || {};
    const channelId = process.env.SLACK_CHANNEL_ID || DEFAULT_CHANNEL_ID;
    const messageText =
      typeof slackEvent.text === 'string' ? slackEvent.text.trim() : '';
    const isHumanMessage =
      slackEvent.type === 'message' &&
      !slackEvent.subtype &&
      !slackEvent.bot_id &&
      Boolean(slackEvent.user);

    if (!isHumanMessage || slackEvent.channel !== channelId || !messageText) {
      return {
        statusCode: 200,
        body: 'ignored',
      };
    }

    await enqueueBackgroundJob(event, {
      eventId: payload.event_id,
      teamId: payload.team_id,
      channelId: slackEvent.channel,
      userId: slackEvent.user,
      text: messageText,
      messageTs: slackEvent.ts,
      replyThreadTs: slackEvent.thread_ts || slackEvent.ts,
    });

    return {
      statusCode: 200,
      body: 'ok',
    };
  } catch (error) {
    console.error('Slack events handler failed', error);
    return {
      statusCode: 500,
      body: 'internal error',
    };
  }
}
