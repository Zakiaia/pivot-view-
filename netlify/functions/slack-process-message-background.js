const DEFAULT_CHANNEL_ID = 'C0AGJAKHTUL';
const DEFAULT_REPOSITORY_URL = 'https://github.com/Zakiaia/pivot-view-';
const DEFAULT_REPOSITORY_REF = 'main';
const CURSOR_API_BASE_URL = 'https://api.cursor.com/v0';
const TERMINAL_AGENT_STATUSES = new Set([
  'FINISHED',
  'FAILED',
  'ERRORED',
  'CANCELLED',
]);

function normalizeHeaders(headers = {}) {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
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

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getInternalSecret() {
  return process.env.INTERNAL_TRIGGER_SECRET || process.env.SLACK_SIGNING_SECRET;
}

function getCursorApiKey() {
  if (!process.env.CURSOR_API_KEY) {
    throw new Error('CURSOR_API_KEY is required');
  }

  return process.env.CURSOR_API_KEY;
}

function getSlackBotToken() {
  if (!process.env.SLACK_BOT_TOKEN) {
    throw new Error('SLACK_BOT_TOKEN is required');
  }

  return process.env.SLACK_BOT_TOKEN;
}

function buildAgentPrompt({ text, userId, channelId }) {
  return [
    'You are answering a Slack question for a team channel.',
    'Use the repository context to answer the question accurately.',
    'Do not modify code, do not create a PR, and do not make commits.',
    'Your job is analysis only.',
    'Reply with a concise, directly usable answer in plain Slack-friendly markdown.',
    'If the repository does not contain enough information, say what is missing and ask one brief clarifying question.',
    '',
    `Slack channel: ${channelId}`,
    `Slack user: ${userId}`,
    `Question: ${text}`,
  ].join('\n');
}

function buildCursorCreateBody(payload) {
  return {
    prompt: buildAgentPrompt(payload),
    source: {
      repository:
        process.env.CURSOR_REPOSITORY_URL || DEFAULT_REPOSITORY_URL,
      ref: process.env.CURSOR_REPOSITORY_REF || DEFAULT_REPOSITORY_REF,
    },
    target: {
      autoCreatePr: false,
      skipReviewerRequest: true,
      openAsCursorGithubApp: false,
    },
  };
}

async function cursorRequest(path, options = {}) {
  const apiKey = getCursorApiKey();
  const auth = Buffer.from(`${apiKey}:`).toString('base64');
  const response = await fetch(`${CURSOR_API_BASE_URL}${path}`, {
    ...options,
    headers: {
      authorization: `Basic ${auth}`,
      'content-type': 'application/json',
      ...(options.headers || {}),
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Cursor API ${path} failed (${response.status}): ${body}`);
  }

  return response.json();
}

async function createCursorAgent(payload) {
  return cursorRequest('/agents', {
    method: 'POST',
    body: JSON.stringify(buildCursorCreateBody(payload)),
  });
}

async function getCursorAgent(agentId) {
  return cursorRequest(`/agents/${agentId}`, {
    method: 'GET',
  });
}

async function waitForCursorAgent(agentId) {
  const timeoutMs = Number(process.env.CURSOR_AGENT_TIMEOUT_MS || 10 * 60 * 1000);
  const pollIntervalMs = Number(
    process.env.CURSOR_AGENT_POLL_INTERVAL_MS || 15 * 1000,
  );
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const agent = await getCursorAgent(agentId);
    if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
      return agent;
    }

    await wait(pollIntervalMs);
  }

  throw new Error(`Timed out waiting for Cursor agent ${agentId}`);
}

async function postSlackMessage({ channelId, threadTs, text }) {
  const response = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${getSlackBotToken()}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      channel: channelId,
      text,
      thread_ts: threadTs,
      mrkdwn: true,
      unfurl_links: false,
      unfurl_media: false,
    }),
  });

  const body = await response.json();
  if (!response.ok || !body.ok) {
    throw new Error(`Slack post failed: ${JSON.stringify(body)}`);
  }
}

function buildAckMessage(agent) {
  const agentUrl = agent?.target?.url;
  return agentUrl
    ? `I started a Cursor agent for this question. I will post the answer here when it finishes.\n${agentUrl}`
    : 'I started a Cursor agent for this question. I will post the answer here when it finishes.';
}

function buildFinalMessage(agent, payload) {
  const summary = typeof agent.summary === 'string' ? agent.summary.trim() : '';
  const agentUrl = agent?.target?.url;
  const mention = `<@${payload.userId}>`;

  if (agent.status === 'FINISHED' && summary) {
    return agentUrl
      ? `${mention} ${summary}\n\nCursor agent: ${agentUrl}`
      : `${mention} ${summary}`;
  }

  if (agent.status === 'FINISHED') {
    return agentUrl
      ? `${mention} The Cursor agent finished, but it did not return a summary. Review it here: ${agentUrl}`
      : `${mention} The Cursor agent finished, but it did not return a summary.`;
  }

  return agentUrl
    ? `${mention} The Cursor agent ended with status \`${agent.status}\`. Review it here: ${agentUrl}`
    : `${mention} The Cursor agent ended with status \`${agent.status}\`.`;
}

export async function handler(event) {
  try {
    const headers = normalizeHeaders(event.headers);
    const expectedSecret = getInternalSecret();

    if (!expectedSecret || headers['x-internal-trigger-secret'] !== expectedSecret) {
      return {
        statusCode: 401,
        body: 'unauthorized',
      };
    }

    const payload = JSON.parse(event.body || '{}');
    const channelId = process.env.SLACK_CHANNEL_ID || DEFAULT_CHANNEL_ID;

    if (payload.channelId !== channelId) {
      return {
        statusCode: 200,
        body: 'ignored',
      };
    }

    const agent = await createCursorAgent(payload);

    await postSlackMessage({
      channelId: payload.channelId,
      threadTs: payload.replyThreadTs,
      text: buildAckMessage(agent),
    });

    const finalAgent = await waitForCursorAgent(agent.id);

    await postSlackMessage({
      channelId: payload.channelId,
      threadTs: payload.replyThreadTs,
      text: buildFinalMessage(finalAgent, payload),
    });

    return jsonResponse(200, {
      ok: true,
      agentId: agent.id,
    });
  } catch (error) {
    console.error('Slack background processor failed', error);

    try {
      const payload = JSON.parse(event.body || '{}');
      if (payload.channelId && payload.replyThreadTs && payload.userId) {
        await postSlackMessage({
          channelId: payload.channelId,
          threadTs: payload.replyThreadTs,
          text: `<@${payload.userId}> I could not get an answer from the Cursor agent for this message.`,
        });
      }
    } catch (notifyError) {
      console.error('Failed to post Slack error message', notifyError);
    }

    return jsonResponse(500, {
      ok: false,
      error: error instanceof Error ? error.message : 'unknown error',
    });
  }
}
