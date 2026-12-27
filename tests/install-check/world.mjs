/**
 * Everything outside the test server that must not be real: Telegram, OpenRouter, the release on GitHub and
 * the services that tell a server its address. Docker, its registries and Hugging Face stay real.
 *
 * `/pressStart?code=…` on the Telegram host plays the person: it delivers `/start CODE` to the registered
 * webhook the way Telegram does, over HTTPS with the secret header, without a server name for a bare IP.
 */
import { readFileSync } from "node:fs";
import https from "node:https";
import { isIP } from "node:net";

const { PUBLIC_IP, SERVER_IP } = process.env;
const BOT_ID = 1234567890;
const RELEASE_FILE = /(install\.sh|osinara-linux-x64(?:\.sha256)?|osinara-installation\.tar\.gz)$/u;
const models = readFileSync("models.json");
let webhook = { hasCertificate: false, secret: "", url: "" };

const readBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
};
const json = (response, status, value) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
};

function deliver(text) {
  const target = new URL(webhook.url);
  const seconds = Math.floor(Date.now() / 1_000);
  const person = { first_name: "Test", id: 777000111, is_bot: false, username: "tester" };
  const update = JSON.stringify({
    message: {
      chat: { first_name: "Test", id: person.id, type: "private" }, date: seconds,
      entities: [{ length: 6, offset: 0, type: "bot_command" }], from: person, message_id: 1, text,
    },
    update_id: seconds,
  });
  return new Promise((resolve) => {
    const request = https.request({
      headers: {
        "content-length": Buffer.byteLength(update), "content-type": "application/json", host: target.host,
        "x-telegram-bot-api-secret-token": webhook.secret,
      },
      host: SERVER_IP, method: "POST", path: target.pathname, port: 443,
      rejectUnauthorized: false, servername: isIP(target.hostname) === 0 ? target.hostname : "",
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on("error", (error) => resolve(error.message));
    request.end(update);
  });
}

function registerWebhook(request, body) {
  if (!request.headers["content-type"].startsWith("multipart/")) {
    const { secret_token: secret, url } = JSON.parse(body);
    webhook = { hasCertificate: false, secret, url };
    return;
  }
  const form = body.toString("latin1");
  const field = (name) => new RegExp(`name="${name}"\\r\\n(?:.*\\r\\n)*?\\r\\n([^\\r]*)`, "u").exec(form)?.[1];
  webhook = { hasCertificate: form.includes("BEGIN CERTIFICATE"), secret: field("secret_token"), url: field("url") };
}

async function telegram(request, response, url, body) {
  if (url.pathname === "/pressStart") return json(response, 200, { status: await deliver(`/start ${url.searchParams.get("code")}`) });
  const [, token, method] = /^\/bot([^/]+)\/(\w+)$/u.exec(url.pathname) ?? [];
  if (token === undefined) return json(response, 200, { ok: true });
  if (!token.startsWith(`${BOT_ID}:`)) return json(response, 401, { description: "Unauthorized", error_code: 401, ok: false });
  if (method === "getMe") {
    return json(response, 200, { ok: true, result: { first_name: "Check", id: BOT_ID, is_bot: true, username: "install_check_bot" } });
  }
  if (method === "getWebhookInfo") {
    return json(response, 200, {
      ok: true, result: { has_custom_certificate: webhook.hasCertificate, pending_update_count: 0, url: webhook.url },
    });
  }
  if (method === "setWebhook") registerWebhook(request, body);
  if (method === "deleteWebhook") webhook = { hasCertificate: false, secret: "", url: "" };
  return json(response, 200, { ok: true, result: true });
}

function openRouter(request, response, url, body) {
  if (url.pathname === "/api/v1/key") {
    return request.headers.authorization === "Bearer sk-or-good"
      ? json(response, 200, { data: { is_free_tier: false, label: "check", limit: null, limit_remaining: null, usage: 1 } })
      : json(response, 401, { error: { code: 401, message: "User not found." } });
  }
  if (url.pathname === "/api/v1/models") {
    response.writeHead(200, { "content-type": "application/json" });
    return response.end(models);
  }
  const { messages, model } = JSON.parse(body);
  const isAnswer = messages.some(({ role }) => role === "tool");
  const message = isAnswer
    ? { content: "OSINARA_MODEL_PROVIDER_SMOKE_OK", role: "assistant" }
    : {
        content: null, role: "assistant",
        tool_calls: [{
          function: { arguments: '{"value":"OSINARA_MODEL_PROVIDER_SMOKE_READY"}', name: "confirm_model_provider" },
          id: "call_1", type: "function",
        }],
      };
  return json(response, 200, {
    choices: [{ finish_reason: isAnswer ? "stop" : "tool_calls", index: 0, message }], created: 1, id: "check", model,
    object: "chat.completion", usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
  });
}

https.createServer({ cert: readFileSync("world.pem"), key: readFileSync("world.key") }, async (request, response) => {
  const host = request.headers.host.split(":")[0];
  const url = new URL(request.url, `https://${host}`);
  const body = await readBody(request);
  if (host === "api.telegram.org") return await telegram(request, response, url, body);
  if (host === "openrouter.ai") return openRouter(request, response, url, body);
  if (host !== "github.com") return response.end(`${PUBLIC_IP}\n`);
  const file = RELEASE_FILE.exec(url.pathname)?.[1];
  if (file === undefined) return response.end("ok");
  const bytes = readFileSync(file);
  response.writeHead(200, { "content-length": bytes.length });
  return response.end(bytes);
}).listen(443);
