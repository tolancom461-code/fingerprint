import { createIngestDatabase } from '../database/ingest-database.js';
import { TiDbDeviceStore } from '../storage/tidb-device-store.js';
import { TiDbDeviceDirectorySyncStore } from '../storage/tidb-device-directory-sync-store.js';
import { TiDbIngestStore } from '../storage/tidb-ingest-store.js';
import { TiDbPunchStore } from '../storage/tidb-punch-store.js';
import { TiDbFinalizationStore } from '../storage/tidb-finalization-store.js';
import { TiDbIngestReadStore } from '../storage/tidb-ingest-read-store.js';
import { TiDbFinalEventsReadStore } from '../storage/tidb-final-events-read-store.js';
import { TiDbPersonDirectoryReadStore } from '../storage/tidb-person-directory-read-store.js';
import { EnvDeviceRegistry } from '../storage/env-device-registry.js';
import { FinalizationService } from '../../application/finalization-service.js';
import { FinalEventsReadService } from '../../application/final-events-read-service.js';
import { PersonDirectoryReadService } from '../../application/person-directory-read-service.js';
import { AutomaticFinalizingPunchStore } from '../../application/automatic-finalizing-punch-store.js';
import { ReceivePunchBatch } from '../../application/receive-punch-batch.js';
import { replayDurableIngest } from '../../application/replay-durable-ingest.js';
import { startDurableIngestRetryLoop } from '../../application/start-durable-ingest-retry-loop.js';
import { startAutomaticFinalizationRetryLoop } from '../../application/start-automatic-finalization-retry-loop.js';
import { VendorAdapterRegistry } from '../vendors/vendor-adapter-registry.js';
import { ZktecoAdmsAdapter } from '../vendors/zkteco/http-adapter.js';
import { looksLikeBiometricTemplateTable } from '../vendors/zkteco/adms-parser.js';
import { createUserQueryProbe } from '../vendors/zkteco/user-query-probe.js';
import { createZktecoUserDirectorySync } from '../vendors/zkteco/user-directory-sync.js';
import { createHttpServer } from '../http/server.js';
import { createCloudIngestPortalHandler } from '../portal/server.js';
import { createAuthenticatedRegistry } from './authenticated-registry.js';
import { createDeviceConnectionDiagnostics } from './device-connection-diagnostics.js';
import { normalizeBasicMachineCredentials } from './basic-machine-credentials.js';
import { normalizeUserProfilePushDevices } from './user-profile-push-policy.js';
import { createFinalEventsApiHandler } from '../integration/final-events-api-server.js';
import { normalizeConsumerApiConfig } from '../integration/consumer-api-credentials.js';
import { programConnectionsConfig } from '../../config/program-connections.js';
import { ProgramConnectionsService } from '../../application/program-connections-service.js';
import { TiDbProgramConnectionsStore } from '../storage/tidb-program-connections-store.js';
import { SourcePunchesService } from '../../application/source-punches-service.js';
import { TiDbSourcePunchesReadStore } from '../storage/tidb-source-punches-read-store.js';
import { DeviceIdentitiesService } from '../../application/device-identities-service.js';
import { TiDbDeviceIdentitiesReadStore } from '../storage/tidb-device-identities-read-store.js';
import { createSourcePunchesApiHandler, createPunchSignal } from '../integration/source-punches-api-server.js';

const defaultLog = Object.freeze({ async write(entry) { process.stdout.write(JSON.stringify(entry) + '\n'); } });
const LOG_TYPES = new Set([
  'cloud_ingest_started', 'cloud_ingest_stopped', 'machine_auth_rejected', 'device_rejected', 'device_policy_rejected',
  'device_request', 'device_options_observed', 'device_operlog_observed', 'devicecmd_result_observed',
  'user_query_probe_sent', 'user_query_probe_reply', 'user_query_probe_profile_observed', 'user_directory_preview_profiles',
  'user_directory_sync_count_requested', 'user_directory_sync_count_verified', 'user_directory_sync_timed_out',
  'user_directory_sync_count_unavailable', 'user_directory_sync_roster_requested', 'user_directory_sync_incomplete',
  'user_directory_sync_reconciled', 'user_directory_sync_store_failed',
  'biometric_payload_discarded', 'unsupported_cdata_discarded', 'punch_batch', 'canonical_punch_processing_failed',
  'biodata_discard_acknowledged', 'biodata_discard_rejected',
  'canonical_punch_replay_failed', 'durable_ingest_replay_completed', 'durable_ingest_retry_sweep_completed',
  'durable_ingest_retry_sweep_failed', 'automatic_finalization_failed', 'automatic_finalization_succeeded',
  'automatic_finalization_unresolved', 'automatic_finalization_retry_failed',
  'automatic_finalization_retry_sweep_completed', 'automatic_finalization_retry_sweep_failed',
  'final_events_api_request_error', 'server_error', 'request_too_large'
]);
const LOG_COUNTS = ['lineCount', 'validCount', 'invalidCount', 'unsafeCount', 'acceptedCount', 'duplicateCount',
  'canonicalInsertedCount', 'canonicalDuplicateCount', 'canonicalPendingCount', 'canonicalNotApplicableCount',
  'recordCount', 'eligibleCount', 'insertedCount', 'failedCount', 'finalCount', 'unresolvedCount',
  'probeAccepted', 'probeProfileCount', 'probeNamePresent', 'probeNameMatches', 'addedCount', 'updatedCount', 'archivedCount',
  'pendingRemovalCount'];

// The optional consumer API uses its own bearer credential and SELECT stores.
export async function startCloudIngest({ config, openDatabase = createIngestDatabase, diagnosticLog = defaultLog } = {}) {
  let database;
  let server;
  let retryLoop;
  let finalizationRetryLoop;
  const log = sanitizedLog(diagnosticLog);
  try {
    const { basicCredentials, consumerApi, userProfilePushDevices } = validateRuntimeConfig(config);
    const programsConfig = config.programConnections == null ? null : programConnectionsConfig({
      BIOMETRIC_INGEST_PROGRAM_CONNECTIONS_ENABLED: 'true', BIOMETRIC_INGEST_SOURCE_STREAM_ID: config.programConnections.streamId
    });
    const userQueryProbe = createUserQueryProbe(config.userQueryProbe, config.allowedDevices, config.userDirectoryPreview);
    const directorySyncEnabled = config.directorySyncMode === 'active';
    let databaseConfig = directorySyncEnabled ? { ...config.database, directorySyncEnabled } : config.database;
    if (programsConfig) databaseConfig = { ...databaseConfig, programConnectionsEnabled: true };
    database = await openDatabase(databaseConfig);
    const databaseReady = await database.checkReady();
    const deviceUserIdentityEnabled = databaseReady?.deviceUserIdentityEnabled === true;
    if (directorySyncEnabled && !deviceUserIdentityEnabled) throw new Error('Directory sync requires the identity schema');
    const directoryStore = directorySyncEnabled ? new TiDbDeviceDirectorySyncStore(database) : null;
    const userDirectorySync = config.directorySyncDevice ? createZktecoUserDirectorySync({ deviceKey: config.directorySyncDevice,
      mode: config.directorySyncMode, write: entry => log.write(entry), onComplete: observation => directoryStore.reconcile(observation) }) : null;
    const deviceRegistry = new EnvDeviceRegistry(config.allowedDevices);
    const connectionDiagnostics = createDeviceConnectionDiagnostics({ allowedDevices: config.allowedDevices });
    const deviceStore = new TiDbDeviceStore(database, { deviceUserIdentityEnabled });
    const ingestStore = new TiDbIngestStore({ pool: database, deviceStore, replayLimit: config.replayLimit,
      autoFinalizeNewCaptures: config.autoFinalizeNewPunches });
    const signal = createPunchSignal();
    const basePunchStore = new TiDbPunchStore({ pool: database, retryDelaySeconds: config.retryDelaySeconds,
      deviceUserIdentityEnabled, onInserted: signal.notify });
    const finalizationStore = new TiDbFinalizationStore(database, { deviceUserIdentityEnabled });
    const finalizationService = new FinalizationService({ finalizationStore });
    await ingestStore.init();
    await basePunchStore.init();
    await replayDurableIngest({ ingestStore, punchStore: basePunchStore, diagnosticLog: log });
    const punchStore = config.autoFinalizeNewPunches ? new AutomaticFinalizingPunchStore({
      punchStore: basePunchStore, finalizationService, diagnosticLog: log, requireDurableEligibility: true
    }) : basePunchStore;
    const receivePunchBatch = new ReceivePunchBatch({ deviceRegistry, ingestStore, punchStore, diagnosticLog: log });
    const adapter = new ZktecoAdmsAdapter({ config: { adms: config.adms, maxBodyBytes: config.maxBodyBytes, attlogAckMode: 'ack' },
      deviceRegistry, receivePunchBatch, diagnosticLog: log, deviceStore, userProfilePushDevices, userQueryProbe, userDirectorySync,
      biodataDiscardDevice: config.biodataDiscardDevice });
    const registry = createAuthenticatedRegistry({ registry: new VendorAdapterRegistry([adapter]), token: config.token,
      basicCredentials, diagnosticLog: log,
      rejectedRequestObserver: req => connectionDiagnostics.recordRejectedRequest(req) });
    const connections = programsConfig ? new ProgramConnectionsService({ store: new TiDbProgramConnectionsStore(database) }) : null;
    if (connections) await connections.assertReady();
    const sourceHandler = connections ? createSourcePunchesApiHandler({ connections, signal,
      directoryService: deviceUserIdentityEnabled ? new DeviceIdentitiesService({
        readStore: new TiDbDeviceIdentitiesReadStore(database, { deviceUserIdentityEnabled }), streamId: programsConfig.streamId }) : null,
      service: new SourcePunchesService({ readStore: new TiDbSourcePunchesReadStore(database, { deviceUserIdentityEnabled }),
        streamId: programsConfig.streamId }) }) : null;
    const portal = createCloudIngestPortalHandler({ config: config.portal, readStore: new TiDbIngestReadStore(database,
      { deviceUserIdentityEnabled, directorySyncEnabled }),
      connectionDiagnostics, deviceDirectoryPreview: userQueryProbe?.directorySnapshot,
      programConnections: connections ? { service: connections, streamId: programsConfig.streamId } : null });
    const consumerHandler = consumerApi ? createFinalEventsApiHandler({
      service: new FinalEventsReadService({ readStore: new TiDbFinalEventsReadStore(database) }),
      personDirectoryService: new PersonDirectoryReadService({ readStore: new TiDbPersonDirectoryReadStore(database) }),
      token: consumerApi.token,
      diagnosticLog: log
    }) : null;
    server = createHttpServer({ adapterRegistry: registry, diagnosticLog: log,
      portalHandler: async (req, res) => {
        const url = new URL(req.url || '/', config.portal.origin);
        if (req.method === 'GET' && url.pathname === '/ready') {
          let ready = false;
          try { await database.checkReady(); ready = true; } catch {}
          const body = JSON.stringify({ status: ready ? 'ready' : 'unavailable', mode: 'database-ingest' });
          res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff' });
          res.end(body);
          return true;
        }
        if (sourceHandler && await sourceHandler(req, res, url)) return true;
        if (consumerHandler && await consumerHandler(req, res, url)) return true;
        return portal(req, res);
      } });
    server.headersTimeout = 10000;
    server.requestTimeout = 10000;
    server.keepAliveTimeout = 5000;
    retryLoop = startDurableIngestRetryLoop({ ingestStore, punchStore, diagnosticLog: log,
      intervalSeconds: config.retrySweepSeconds });
    finalizationRetryLoop = config.autoFinalizeNewPunches ? startAutomaticFinalizationRetryLoop({
      finalizationStore, finalizationService, diagnosticLog: log,
      intervalSeconds: config.retrySweepSeconds, retryDelaySeconds: config.retryDelaySeconds
    }) : null;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => { server.removeListener('error', reject); resolve(); });
    });
    await log.write({ type: 'cloud_ingest_started' });
  } catch {
    retryLoop?.stop();
    finalizationRetryLoop?.stop();
    await closeServer(server);
    try { await database?.end(); } catch {}
    throw Object.assign(new Error('The authenticated cloud ingest listener could not start'), { code: 'CLOUD_INGEST_START_FAILED' });
  }
  let closing;
  return Object.freeze({ address: Object.freeze({ ...server.address() }), close() {
    if (closing) return closing;
    retryLoop?.stop();
    finalizationRetryLoop?.stop();
    closing = (async () => {
      await closeServer(server);
      await database.end();
      await log.write({ type: 'cloud_ingest_stopped' });
    })();
    return closing;
  } });
}

function sanitizedLog(sink) {
  return Object.freeze({ async write(entry) {
    const clean = { type: LOG_TYPES.has(entry?.type) ? entry.type : 'diagnostic', occurredAt: new Date().toISOString() };
    if ((clean.type === 'biometric_payload_discarded' || clean.type === 'biodata_discard_acknowledged' ||
         clean.type === 'biodata_discard_rejected') && looksLikeBiometricTemplateTable(entry.table)) {
      clean.table = entry.table.trim().toUpperCase();
      if (Number.isSafeInteger(entry.bytes) && entry.bytes >= 0) clean.bytes = entry.bytes;
    }
    for (const field of LOG_COUNTS) {
      const value = entry?.[field];
      if (Number.isSafeInteger(value) && value >= 0) clean[field] = value;
    }
    try { await sink?.write(clean); } catch { /* Diagnostics do not alter the durable ACK decision. */ }
  } });
}

async function closeServer(server) {
  if (!server?.listening) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => { server.closeAllConnections(); resolve(); }, 2000);
    timer.unref();
    server.close(() => { clearTimeout(timer); resolve(); });
    server.closeIdleConnections();
  });
}

function validateRuntimeConfig(config) {
  if (!config || typeof config !== 'object' || !['127.0.0.1', '0.0.0.0', '::1'].includes(config.host) ||
      !Number.isInteger(config.port) || config.port < 0 || config.port > 65535 ||
      typeof config.token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(config.token) ||
      !Array.isArray(config.allowedDevices) || config.allowedDevices.length === 0 ||
      config.allowedDevices.some(value => typeof value !== 'string' || !/^zkteco:[A-Za-z0-9._-]{1,128}$/.test(value)) ||
      typeof config.autoFinalizeNewPunches !== 'boolean' || !config.database || !config.portal ||
      !Number.isInteger(config.maxBodyBytes) || config.maxBodyBytes < 1024 || config.maxBodyBytes > 10485760 ||
      ![config.retrySweepSeconds, config.retryDelaySeconds].every(value => Number.isInteger(value) && value >= 1 && value <= 3600) ||
      !Number.isInteger(config.replayLimit) || config.replayLimit < 1 || config.replayLimit > 10000 || !config.adms) {
    throw new Error('Invalid cloud ingest runtime configuration');
  }
  if (Boolean(config.directorySyncDevice) !== Boolean(config.directorySyncMode) ||
      (config.directorySyncDevice && (!config.allowedDevices.includes(config.directorySyncDevice) ||
        !['observe', 'active'].includes(config.directorySyncMode) || config.userQueryProbe || config.userDirectoryPreview))) {
    throw new Error('Invalid device directory sync configuration');
  }
  if (config.biodataDiscardDevice && (!config.allowedDevices.includes(config.biodataDiscardDevice) ||
      config.biodataDiscardDevice !== (config.directorySyncDevice || config.userDirectoryPreview))) {
    throw new Error('BIODATA discard requires the same device as the directory sync or preview');
  }
  const basicCredentials = normalizeBasicMachineCredentials(config.basicCredentials);
  const consumerApi = normalizeConsumerApiConfig(config.consumerApi, {
    ingestToken: config.token,
    basicPassword: basicCredentials?.password
  });
  const userProfilePushDevices = normalizeUserProfilePushDevices(config.userProfilePushDevices, config.allowedDevices);
  return { basicCredentials, consumerApi, userProfilePushDevices };
}
