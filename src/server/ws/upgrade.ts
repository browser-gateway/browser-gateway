import { IncomingMessage } from "node:http";
import { safeTokenCompare } from "../util/token-compare.js";
import { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { Gateway } from "../../core/index.js";
import type { ProviderState } from "../../core/types.js";
import type { RelayTransport, RelayCloseReason } from "../../core/transport.js";
import { isClientSessionKey, resolveProviderOutbound, withResumeToken, PROVIDER_RESUME_TOKEN_HEADER } from "../../core/transport.js";
import type { ReconnectRegistry } from "../../core/proxy/reconnect.js";
import { NodeTcpPipeTransport } from "../transport/node.js";
import { isEligibleForProfile } from "../../core/router/selector.js";
import {
  isReadOnlyProfileRequest,
  LifecycleError,
  type ProfileLifecycle,
  type AcquiredProfile,
} from "../profile/lifecycle.js";
import {
  browserserveHttp,
  dropOffProfile,
  fromBrowserservePayload,
  pickUpProfile,
  toBrowserservePayload,
  withProfileToken,
} from "../profile/browserserve-channel.js";
import { createLiveUpgradeHandler } from "../live/upgrade.js";
import { parseAllowedOrigins } from "../util/request.js";
import { isHostAllowed, isOriginAllowed, parseAllowedHosts } from "../util/origin.js";
import type { ReplayConfig } from "../../core/types.js";
import { handlePipelineRelay } from "./pipeline-relay.js";
import { ScreencastCapturePlugin } from "../../pipeline/plugins/screencast-capture.js";
import { ProfileResidueError } from "../../pipeline/plugins/profile.js";
import { BrowserCloseAsDisconnectPlugin } from "../../pipeline/plugins/browser-close-as-disconnect.js";
import { NodeReplayStorage } from "../replay/node-storage.js";
import { CHUNK_MAX_BYTES, CHUNK_MAX_ELAPSED_MS } from "../replay/constants.js";
import type { CdpPlugin } from "../../pipeline/types.js";
import { makeProfilePluginFromAcquired } from "../profile/preloaded-profile-plugin.js";
import { ProxyContextPlugin } from "../../pipeline/plugins/proxy-context.js";
import { isEligibleProviderForProxy } from "../../core/providers/effective.js";
import { resolveRequestedProxy, type RequestedProxy } from "./proxy-request.js";

/** How long to wait for a held profile lock to release before returning 409. */
const PROFILE_LOCK_WAIT_MS = 15_000;
const PROFILE_LOCK_POLL_MS = 500;
const PROVIDER_PROBE_WAIT_MS = 5_000;

function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  if (!header.startsWith("Bearer ")) return undefined;
  return header.slice(7);
}

function anyProviderEligibleForProfile(gateway: Gateway, profileId: string): boolean {
  return gateway.registry.getAll().some((p) => isEligibleForProfile(p.config, profileId));
}

interface PluginListInputs {
  proxy: RequestedProxy | null;
  acquired: AcquiredProfile | null;
  isBrowserserveProfile: boolean;
  freshBrowser: boolean;
  sessionRecord: boolean;
  sessionId: string;
  providerId: string;
  pipelineReplay: PipelineReplayContext | undefined;
  profileLifecycle: ProfileLifecycle | undefined;
  logger: Logger;
}

/** Builds the plugin list for a single provider attempt. Empty list → the
 *  session takes the byte-pipe fast lane. */
function buildPluginList(inputs: PluginListInputs): CdpPlugin[] {
  const plugins: CdpPlugin[] = [];

  const proxyPlugin = inputs.proxy
    ? new ProxyContextPlugin({ proxyServer: inputs.proxy.proxy.server, bypass: inputs.proxy.bypass })
    : null;
  if (proxyPlugin) plugins.push(proxyPlugin);

  if (inputs.acquired && !inputs.isBrowserserveProfile && inputs.profileLifecycle) {
    plugins.push(makeProfilePluginFromAcquired(
      inputs.acquired,
      inputs.profileLifecycle,
      inputs.logger,
      proxyPlugin
        ? { providerId: inputs.providerId, skipResidueCheck: inputs.freshBrowser, browserContextId: () => proxyPlugin.proxiedContextId }
        : { providerId: inputs.providerId },
    ));
  }

  if (inputs.acquired && inputs.isBrowserserveProfile && !inputs.acquired.readOnly) {
    plugins.push(new BrowserCloseAsDisconnectPlugin());
  }

  if (inputs.sessionRecord && inputs.pipelineReplay) {
    plugins.push(new ScreencastCapturePlugin({
      sessionId: inputs.sessionId,
      providerId: inputs.providerId,
      profileId: inputs.acquired?.profileId,
      storage: new NodeReplayStorage(inputs.pipelineReplay.storePath),
      format: inputs.pipelineReplay.replayConfig.capture.format,
      quality: inputs.pipelineReplay.replayConfig.capture.quality,
      everyNthFrame: inputs.pipelineReplay.replayConfig.capture.everyNthFrame,
      maxBytesPerSession: inputs.pipelineReplay.replayConfig.maxBytesPerSession,
      chunkMaxBytes: CHUNK_MAX_BYTES,
      chunkMaxElapsedMs: CHUNK_MAX_ELAPSED_MS,
      logger: (msg, data) => inputs.logger.warn(data ?? {}, msg),
    }));
  }

  return plugins;
}

/** Pipeline-relay hooks that carry a profile through browserserve's own
 *  hand-off: drop off before connecting, pick up after the session ends. */
function browserserveHandOffHooks(
  acquired: AcquiredProfile,
  profileLifecycle: ProfileLifecycle,
  logger: Logger,
): { prepareUpstreamUrl: (url: string) => Promise<string>; onSessionEnded: () => void } {
  let handOff: { url: string; token: string } | null = null;
  return {
    prepareUpstreamUrl: async (url) => {
      handOff = await handOffBrowserserveProfile(url, acquired);
      return handOff.url;
    },
    onSessionEnded: () => {
      if (!handOff) return;
      if (acquired.readOnly) {
        void profileLifecycle.release(acquired);
        return;
      }
      pickUpBrowserserveProfile(handOff.url, handOff.token, acquired, profileLifecycle, logger);
    },
  };
}

/** Hands a profile to a browserserve provider and returns the url that
 *  connects with it. */
async function handOffBrowserserveProfile(
  resolvedUrl: string,
  acquired: AcquiredProfile,
): Promise<{ url: string; token: string }> {
  const { base, authToken } = browserserveHttp(resolvedUrl);
  const token = await dropOffProfile(base, authToken, toBrowserservePayload(acquired));
  // readOnly=1 tells browserserve to skip capture on close
  const url = withProfileToken(resolvedUrl, token) + (acquired.readOnly ? "&readOnly=1" : "");
  return { url, token };
}

function pickUpBrowserserveProfile(
  resolvedUrl: string,
  token: string,
  acquired: AcquiredProfile,
  profileLifecycle: ProfileLifecycle,
  logger: Logger,
): void {
  const { base, authToken } = browserserveHttp(resolvedUrl);
  const pickUp = pickUpProfile(base, authToken, token)
    .then((captured) =>
      captured
        ? profileLifecycle.commitCaptured(acquired, fromBrowserservePayload(captured))
        : profileLifecycle.release(acquired),
    )
    .catch((err) => {
      logger.warn(
        { profileId: acquired.profileId, error: err instanceof Error ? err.message : String(err) },
        "browserserve profile pick-up failed",
      );
      return profileLifecycle.release(acquired).catch(() => undefined);
    });
  void profileLifecycle.track(pickUp);
}

function respondError(socket: Duplex, status: number, body: Record<string, unknown>): void {
  const text = JSON.stringify(body);
  const statusText = HTTP_STATUS_TEXT[status] ?? "Error";
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n` +
      text,
  );
  socket.destroy();
}

const HTTP_STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  404: "Not Found",
  409: "Conflict",
  500: "Internal Server Error",
  503: "Service Unavailable",
};

export interface PipelineReplayContext {
  storePath: string;
  replayConfig: ReplayConfig;
}

export function createWebSocketHandler(
  gateway: Gateway,
  logger: Logger,
  token?: string,
  reconnectRegistry?: ReconnectRegistry,
  profileLifecycle?: ProfileLifecycle,
  transport: RelayTransport = new NodeTcpPipeTransport(),
  pipelineReplay?: PipelineReplayContext,
) {

  const liveHandler = createLiveUpgradeHandler({ gateway, logger, token, profileLifecycle });
  const allowedOrigins = parseAllowedOrigins(process.env.BG_ALLOWED_ORIGINS);
  const allowedHosts = parseAllowedHosts(process.env.BG_ALLOWED_HOSTS);

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname !== "/v1/live" && url.pathname !== "/v1/connect") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!isOriginAllowed(req, allowedOrigins)) {
      logger.warn({ origin: req.headers.origin, path: url.pathname }, "ws upgrade: foreign Origin rejected");
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!token && !isHostAllowed(req, allowedHosts)) {
      logger.warn({ host: req.headers.host, path: url.pathname }, "ws upgrade: non-loopback Host rejected without BG_TOKEN");
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    if (url.pathname === "/v1/live") {
      await liveHandler.handle(req, socket, head);
      return;
    }

    if (token) {
      const queryToken = url.searchParams.get("token");
      const bearerToken = extractBearerToken(req.headers.authorization);
      const reqToken = queryToken ?? bearerToken;

      if (!reqToken || !safeTokenCompare(reqToken, token)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      if (bearerToken && safeTokenCompare(bearerToken, token)) {
        stripRequestHeader(req, "authorization");
      }
    }

    if (gateway.shuttingDown) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n\r\n" +
        JSON.stringify({ error: "Gateway is shutting down" }));
      socket.destroy();
      return;
    }

    const effective = await applySessionDefaultsForUrl(url, gateway.config, profileLifecycle, logger);
    const sessionRecord = effective.searchParams.get("session_record") === "true";

    // Profile acquisition — lock + decrypt happen BEFORE provider selection so we
    // fail-fast on contention. Inject happens after we have a wsUrl.
    const profileId = effective.searchParams.get("profile");
    const readOnly = isReadOnlyProfileRequest(effective);
    const proxyRequest = resolveRequestedProxy(gateway, effective, {
      targetProviderId: url.searchParams.get("provider") ?? undefined,
    });
    if (!proxyRequest.ok) {
      respondError(socket, proxyRequest.status, proxyRequest.body);
      return;
    }
    const requestedProxy = proxyRequest.requested;
    let acquired: AcquiredProfile | null = null;
    if (profileId !== null) {
      if (!profileLifecycle) {
        respondError(socket, 400, { error: "profiles are not enabled on this gateway" });
        return;
      }
      if (readOnly) {
        // Read-only: load WITHOUT locking so many sessions can share the profile
        // at once; nothing is written back.
        try {
          acquired = await profileLifecycle.acquireReadOnly(profileId);
          logger.info(
            { profileId, readOnly: true, isExisting: acquired.isExisting, cookies: acquired.cookies.length },
            "profile lifecycle: acquired (read-only)",
          );
        } catch (err) {
          if (err instanceof LifecycleError && err.reason === "INVALID_ID") {
            respondError(socket, 400, { error: err.message });
            return;
          }
          logger.error(
            { profileId, error: err instanceof Error ? err.message : String(err) },
            "profile acquire failed",
          );
          respondError(socket, 500, { error: "profile acquire failed" });
          return;
        }
      } else {
      // A held lock is usually the previous session's async commit finishing.
      // Wait for it to release (bounded) rather than failing fast with 409.
      const lockDeadline = Date.now() + PROFILE_LOCK_WAIT_MS;
      let acquireFailed = false;
      for (;;) {
        try {
          acquired = await profileLifecycle.acquire(profileId);
          logger.info(
            { profileId, isExisting: acquired.isExisting, cookies: acquired.cookies.length },
            "profile lifecycle: acquired",
          );
          break;
        } catch (err) {
          if (err instanceof LifecycleError) {
            if (err.reason === "INVALID_ID") {
              respondError(socket, 400, { error: err.message });
              acquireFailed = true;
              break;
            }
            if (err.reason === "LOCK_HELD") {
              if (Date.now() < lockDeadline) {
                await new Promise((r) => setTimeout(r, PROFILE_LOCK_POLL_MS));
                continue;
              }
              respondError(socket, 409, { error: err.message });
              acquireFailed = true;
              break;
            }
            logger.error({ profileId, reason: err.reason, error: err.message }, "profile acquire failed");
            respondError(socket, 500, { error: "profile acquire failed" });
            acquireFailed = true;
            break;
          }
          logger.error(
            { profileId, error: err instanceof Error ? err.message : String(err) },
            "profile acquire failed",
          );
          respondError(socket, 500, { error: "profile acquire failed" });
          acquireFailed = true;
          break;
        }
      }
      if (acquireFailed) return;
      }
    }

    // Session reconnection
    const sessionKey = url.searchParams.get("sessionKey");
    const clientKey = isClientSessionKey(sessionKey) ? sessionKey : null;
    const reconnectSessionId = url.searchParams.get("sessionId") ?? clientKey;
    if (reconnectSessionId && reconnectRegistry) {
      const parked = reconnectRegistry.claim(reconnectSessionId);

      if (!parked) {
        logger.debug({ sessionId: reconnectSessionId }, "session reconnect: not found or expired");
        // Fall through to normal routing - not an error, just creates a new session
      } else {
        const provider = gateway.registry.get(parked.providerId);

        if (!provider) {
          logger.warn({ sessionId: reconnectSessionId, providerId: parked.providerId }, "session reconnect: provider no longer exists");
        } else if (!gateway.acquireSlot(provider.id, reconnectSessionId)) {
          logger.warn({ sessionId: reconnectSessionId, providerId: provider.id }, "session reconnect: provider at capacity");
        } else {
          logger.info({ sessionId: reconnectSessionId, providerId: provider.id }, "session reconnecting to same provider");

          const resumeToken = acquired ? undefined : parked.resumeToken;
          const connected = await pipeToProvider(
            gateway, logger, transport, socket, head, req, reconnectSessionId, provider, reconnectRegistry,
            profileLifecycle, acquired, resumeToken,
          );

          if (connected) {
            acquired = null;
            return;
          }

          gateway.releaseSlot(reconnectSessionId, provider.id);
          if (!resumeToken) gateway.recordFailure(provider.id);
          logger.warn({ sessionId: reconnectSessionId }, "session reconnect: failed to connect to provider");
        }
      }
    }

    // Normal routing (new session or failed reconnect)
    const sessionId = clientKey && !gateway.sessions.get(clientKey) ? clientKey : randomUUID();

    // Optional pin to a specific provider. Used internally by the REST/MCP
    // dispatcher so users can target one backend. When set, failover is
    // disabled — the request either runs on this provider or fails.
    const targetProviderId = url.searchParams.get("provider") ?? undefined;
    if (targetProviderId && !gateway.registry.get(targetProviderId)) {
      respondError(socket, 400, {
        error: `Provider '${targetProviderId}' not configured`,
        availableProviders: gateway.registry.getAll().map((p) => p.id),
      });
      return;
    }

    let lastResidueError: ProfileResidueError | undefined;

    const tryConnect = async (): Promise<boolean> => {
      const candidates = gateway.selectProviderWithFallbacks(targetProviderId, profileId, readOnly);

      if (candidates.length === 0 && gateway.registry.size() === 0) {
        return false;
      }

      for (const provider of candidates) {
        if (requestedProxy && !isEligibleProviderForProxy(provider.config, requestedProxy.proxy)) continue;
        if (!gateway.acquireSlot(provider.id, sessionId)) {
          logger.debug({ sessionId, providerId: provider.id }, "provider at capacity, trying next");
          continue;
        }

        // browserserve gets the profile out-of-band via HTTP drop-off;
        // that keeps the byte-pipe. External providers with a profile use
        // ProfilePlugin. session_record adds ScreencastCapturePlugin.
        if (acquired) await gateway.registry.awaitProbe(provider.id, PROVIDER_PROBE_WAIT_MS);
        const freshBrowser = provider.detectedKind === "browserserve";
        const isBrowserserveProfile = acquired !== null && freshBrowser && requestedProxy === null;
        const plugins = buildPluginList({
          proxy: requestedProxy,
          acquired,
          isBrowserserveProfile,
          freshBrowser,
          sessionRecord,
          sessionId,
          providerId: provider.id,
          pipelineReplay,
          profileLifecycle,
          logger,
        });

        let connected: boolean;
        let heldByOtherProfile = false;
        if (plugins.length > 0) {
          const handOff = isBrowserserveProfile && profileLifecycle
            ? browserserveHandOffHooks(acquired!, profileLifecycle, logger)
            : {};
          const relayResult = await handlePipelineRelay({
            gateway, logger, req, socket, head, provider, sessionId,
            plugins,
            profileId: acquired?.profileId,
            proxyName: requestedProxy?.name,
            reconnectRegistry,
            ...handOff,
          });
          if (!relayResult.connected && relayResult.residue) {
            lastResidueError = relayResult.residue;
            heldByOtherProfile = true;
          }
          connected = relayResult.connected;
        } else {
          connected = await pipeToProvider(
            gateway, logger, transport, socket, head, req, sessionId, provider, reconnectRegistry,
            profileLifecycle, acquired,
          );
        }

        if (connected) {
          acquired = null;
          return true;
        }

        gateway.releaseSlot(sessionId, provider.id);
        if (!heldByOtherProfile) gateway.recordFailure(provider.id);
      }

      return false;
    };

    try {
      if (await tryConnect()) return;

      const slotAvailable = await gateway.waitForSlot(undefined, targetProviderId, profileId);
      if (slotAvailable && await tryConnect()) return;

      logger.warn(
        { sessionId, queueSize: gateway.queueSize, targetProviderId, profileId },
        "connection failed, all providers exhausted",
      );
      if (lastResidueError) {
        respondError(socket, 409, {
          error: "provider_holds_different_profile",
          providerId: lastResidueError.providerId,
          currentProfile: lastResidueError.currentProfile,
          requestedProfile: lastResidueError.requestedProfile,
          hint: "This provider currently holds a different profile's state. Retry with a different provider, or wait for the browser instance to release.",
        });
      } else if (targetProviderId) {
        respondError(socket, 503, { error: `Provider '${targetProviderId}' unavailable (cooldown, saturated, or not eligible for profile)` });
      } else if (profileId !== null && !anyProviderEligibleForProfile(gateway, profileId)) {
        respondError(socket, 400, {
          error: `No provider serves profile '${profileId}': every enabled provider is set to a different profile.`,
        });
      } else {
        respondError(socket, 503, { error: "All providers unavailable" });
      }
    } finally {
      // If the profile was acquired but never handed off to a successful pipe, release it.
      if (acquired && profileLifecycle) {
        await profileLifecycle.release(acquired);
        acquired = null;
      }
    }
  }

  return { handleUpgrade };
}

import { resolveWsUrl, isHttpUrl } from "../../core/providers/cdp.js";
import { applySessionDefaultsForUrl } from "../profile/profile-proxy.js";

// L1 fix: bounded LRU. If you remove and re-add providers many times the cache
// would otherwise grow forever; in practice the cap is reached by anyone using
// many distinct provider URLs, so the bound is defense-in-depth.
const cdpUrlCache = new Map<string, { wsUrl: string; resolvedAt: number }>();
const CDP_CACHE_TTL = 30000;
const CDP_CACHE_MAX = 256;

async function cachedResolveWsUrl(
  providerUrl: string,
  timeoutMs: number,
  headers?: Record<string, string>,
): Promise<string> {
  if (!isHttpUrl(providerUrl)) return providerUrl;

  const cached = cdpUrlCache.get(providerUrl);
  if (cached && Date.now() - cached.resolvedAt < CDP_CACHE_TTL) {
    // Refresh LRU position
    cdpUrlCache.delete(providerUrl);
    cdpUrlCache.set(providerUrl, cached);
    return cached.wsUrl;
  }

  const resolved = await resolveWsUrl(providerUrl, Math.min(timeoutMs, 3000), headers);
  if (resolved !== providerUrl) {
    if (cdpUrlCache.size >= CDP_CACHE_MAX) {
      // Evict oldest entry (Map iteration order = insertion order)
      const oldestKey = cdpUrlCache.keys().next().value;
      if (oldestKey !== undefined) cdpUrlCache.delete(oldestKey);
    }
    cdpUrlCache.set(providerUrl, { wsUrl: resolved, resolvedAt: Date.now() });
  }
  return resolved;
}

async function pipeToProvider(
  gateway: Gateway,
  logger: Logger,
  transport: RelayTransport,
  clientSocket: Duplex,
  head: Buffer,
  req: IncomingMessage,
  sessionId: string,
  provider: ProviderState,
  reconnectRegistry?: ReconnectRegistry,
  profileLifecycle?: ProfileLifecycle,
  acquired?: AcquiredProfile | null,
  resumeToken?: string,
): Promise<boolean> {
  let resolvedUrl: string;
  try {
    resolvedUrl = await cachedResolveWsUrl(
      provider.config.url,
      gateway.config.gateway.connectionTimeout,
      provider.config.headers,
    );
  } catch {
    resolvedUrl = provider.config.url;
  }

  // browserserve providers seed/capture the full profile (incl. IndexedDB) over
  // their own channel: drop the profile off, connect with a one-shot token, and
  // pick the captured profile up on close. External providers use CDP inject.
  const isBrowserserve = provider.detectedKind === "browserserve";
  let browserserveToken: string | null = null;
  let issuedResumeToken: string | undefined;
  if (resumeToken) resolvedUrl = withResumeToken(resolvedUrl, resumeToken);

  if (acquired && profileLifecycle) {
    if (isBrowserserve) {
      try {
        const handOff = await handOffBrowserserveProfile(resolvedUrl, acquired);
        browserserveToken = handOff.token;
        resolvedUrl = handOff.url;
      } catch (err) {
        logger.warn(
          { sessionId, providerId: provider.id, error: err instanceof Error ? err.message : String(err) },
          "browserserve profile drop-off failed, trying next provider",
        );
        return false;
      }
    } else {
      try {
        await profileLifecycle.inject(acquired, resolvedUrl);
      } catch (err) {
        logger.warn(
          {
            sessionId,
            providerId: provider.id,
            error: err instanceof Error ? err.message : String(err),
          },
          "profile inject failed, trying next provider",
        );
        return false;
      }
    }
  }

  logger.info({ sessionId, providerId: provider.id }, "connecting to provider");

  const startTime = Date.now();
  let cleanedUp = false;

  const onTerminalClose = (reason: RelayCloseReason): void => {
    if (cleanedUp) return;
    cleanedUp = true;

    const source = closeReasonToSource(reason);
    const session = gateway.sessions.remove(sessionId);
    gateway.releaseSlot(sessionId, provider.id);

    const durationMs = Date.now() - startTime;
    gateway.recordSuccess(provider.id, durationMs);

    if (reconnectRegistry && session) {
      const clientLeft = reason.kind === "client-closed" || reason.kind === "client-error";
      reconnectRegistry.park(
        sessionId,
        provider.id,
        provider.config.url,
        session.connectedAt,
        session.messageCount,
        clientLeft && !acquired ? issuedResumeToken : undefined,
      );
      logger.info({ sessionId, providerId: provider.id, durationMs }, "session parked for reconnection");
    }

    gateway.emit("session.ended", { sessionId, providerId: provider.id, durationMs });

    logger.info(
      {
        sessionId,
        providerId: provider.id,
        durationMs,
        messageCount: session?.messageCount ?? 0,
        source,
      },
      "session ended",
    );

    if (acquired && profileLifecycle) {
      const capturedAcquired = acquired;
      if (capturedAcquired.readOnly) {
        void profileLifecycle.release(capturedAcquired);
      } else if (isBrowserserve && browserserveToken) {
        pickUpBrowserserveProfile(resolvedUrl, browserserveToken, capturedAcquired, profileLifecycle, logger);
      } else {
        profileLifecycle.commit(capturedAcquired, resolvedUrl).catch((err) => {
          logger.warn(
            {
              profileId: capturedAcquired.profileId,
              error: err instanceof Error ? err.message : String(err),
            },
            "profile commit failed",
          );
        });
      }
    }
  };

  const outbound = resolveProviderOutbound(resolvedUrl, provider.config.headers);
  const responseHeaders: Record<string, string> = {};
  const relayResult = await transport.relay({
    client: clientSocket,
    clientMeta: { req, head },
    upstreamUrl: outbound.upstreamUrl,
    upstreamHeaders: outbound.upstreamHeaders,
    sessionId,
    connectionTimeoutMs: gateway.config.gateway.connectionTimeout,
    responseHeaders,
    onUpgrade: (info) => {
      issuedResumeToken = info.responseHeaders?.[PROVIDER_RESUME_TOKEN_HEADER];
      responseHeaders["X-Session-Resumable"] = issuedResumeToken && !acquired ? "true" : "false";
      if (resumeToken) responseHeaders["X-Session-Resumed"] = "true";
      gateway.sessions.create(sessionId, provider.id, acquired?.profileId);
      gateway.recordConnected(provider.id);
      gateway.sessions.setCloser(sessionId, () => clientSocket.destroy());
      gateway.emit("session.created", { sessionId, providerId: provider.id });
      logger.info({ sessionId, providerId: provider.id }, "session established");
    },
    onMessage: () => {
      gateway.sessions.recordActivity(sessionId);
    },
    onClose: onTerminalClose,
  });

  if (!relayResult.connected) {
    const reason = relayResult.reason;
    if (reason?.kind === "upstream-rejected") {
      logger.warn(
        { sessionId, providerId: provider.id, status: reason.status, response: reason.body?.slice(0, 200) },
        "provider rejected upgrade",
      );
      cdpUrlCache.delete(provider.config.url);
    } else if (reason?.kind === "upstream-timeout") {
      logger.warn({ sessionId, providerId: provider.id }, "provider connection timed out");
    } else if (reason?.kind === "upstream-error") {
      logger.warn(
        { sessionId, providerId: provider.id, error: reason.error.message },
        "provider connection failed",
      );
    }
    return false;
  }

  return true;
}

function closeReasonToSource(reason: RelayCloseReason): string {
  switch (reason.kind) {
    case "client-closed":
      return "client";
    case "client-error":
      return "client-error";
    case "upstream-closed":
      return "provider";
    case "upstream-error":
      return "provider-error";
    case "upstream-rejected":
      return "provider-rejected";
    case "upstream-timeout":
      return "provider-timeout";
  }
}


function stripRequestHeader(req: IncomingMessage, name: string): void {
  delete req.headers[name];
  const raw = req.rawHeaders;
  for (let i = raw.length - 2; i >= 0; i -= 2) {
    if (raw[i]?.toLowerCase() === name) raw.splice(i, 2);
  }
}
