import { promises as fs } from 'fs';
import { atomicWriter } from './AtomicWriter.js';
import { backupManager } from './BackupManager.js';
import { versionManager } from '../history/VersionManager.js';
import { auditLogger } from '../audit/AuditLogger.js';
import {
  classifyFile, isDialplanPath, isSipProfilePath, readOnlyError, gatewayFileReadOnlyError, OWNER,
} from '../ownership/ownership.js';
import {
  MASK, isSecretField, maskText, maskDiffLines, maskDeep, maskError, secretValuesOf, countMasks, hasMaskedSecret, restoreMaskedChanges,
} from '../secrets/secretFields.js';
import { configChecksum, checksumMatches, checksumKind, exactContentOf } from '../secrets/versionSecrets.js';
import { loadTenantGatewayNames, hasGatewayMarker } from '../secrets/tenantGatewayNames.js';
import { withFsWriterLock } from '../../../src/services/fsWriterLock.js';
import { isFsEnrsRestorablePath } from '../../../src/services/managedFileWriter.js';

/**
 * DeploymentManager — executes the full 11-step deploy and rollback pipelines.
 *
 * Responsibilities:
 *  1. Re-read the config file from disk (never trust caller-supplied content)
 *  2. Delegate parse/apply/validate/serialize to the provider
 *  3. Backup, snapshot, atomic-write, reload, verify, audit
 *
 * Providers are pure — they never touch the filesystem.
 * This class owns all I/O.
 *
 * D4 (secrets, plan FS-ENGINEERING/feature-briefs/enrs-d4-config-center-secrets.md):
 *  - every output (preview texts, diffs, results, audit rows, error text) is masked (secrets/secretFields.js);
 *  - a change that leaves a masked field as "••••" keeps the live value; •••• is never written to a file;
 *  - fingerprints are keyed when the key is loaded; the drift check also accepts the plain ones;
 *  - rollback deploys the exact stored copy and refuses, before writing, a version without one;
 *  - tenant gateway files (sip_profiles/, Gateways module) are view-only here (D4-d).
 *
 * PR-E: deploy and rollback run inside the shared FreeSWITCH writer lock (fsWriterLock.js): the write, the reload
 * strategy and the auto-restore; every rename and reload is fenced (AtomicWriter, FreeSwitchDriver). The auto-restore
 * writes back only a path FS-ENRS manages (isFsEnrsRestorablePath), from the backup made in this same deploy.
 */
export class DeploymentManager {

  #loadGatewayNames;

  /** @param {object} [opts] { loadGatewayNames: async () => Set<string> } (tests inject it) */
  constructor({ loadGatewayNames = loadTenantGatewayNames } = {}) {
    this.#loadGatewayNames = loadGatewayNames;
  }

  /**
   * Preview changes without writing anything to disk.
   *
   * @param {object} provider — ConfigurationProvider instance
   * @param {Array}  changes  — array of change objects
   * @param {object} context  — { userId, tenantId, reason? }
   * @returns {Promise<object>}
   */
  async preview(provider, changes, context = {}) {
    const started = Date.now();

    // Step 1: Read from disk.
    const filePath   = provider.getFilePath();
    const rawContent = await this.#readFile(filePath);

    // Step 1b: Drift check (preview — same as deploy, no write).
    if (context.expectedChecksum && !checksumMatches(rawContent, context.expectedChecksum)) {
      throw driftError('Configuration changed outside the UI since you loaded this page. ' +
        'Reload the page to fetch the latest version before previewing.');
    }

    // Step 2: Parse.
    const parsed = provider.parse(rawContent);

    // Step 3: Apply changes (D4: a masked field left as •••• keeps its live value).
    const effective = restoreMaskedChanges(changes, parsed, rawContent, provider.id);
    const proposed = provider.applyChanges(parsed, effective);

    // Step 4: Validate proposed state.
    const validation = provider.validate(proposed);

    // Step 5: Serialize proposed state.
    const proposedRaw = provider.serialize(proposed);
    if (hasMaskedSecret(proposedRaw, provider.id) || countMasks(proposedRaw) > countMasks(rawContent)) {
      validation.valid = false;
      validation.errors = [...(validation.errors ?? []), MASKED_VALUE_MESSAGE];
    }

    // Step 6: Compute diff.
    const diffSummary = provider.diff(rawContent, proposedRaw);
    const secrets = secretsOf(provider.id, rawContent, proposedRaw, effective);

    // Step 7: Log preview to audit trail.
    await auditLogger.log({
      tenantId:   context.tenantId,
      userId:     context.userId,
      providerId: provider.id,
      action:     'preview',
      filePath,
      status:     'success',
      durationMs: Date.now() - started,
    });

    return {
      providerId:     provider.id,
      filePath,
      currentRaw:     maskText(rawContent, provider.id),
      proposedRaw:    maskText(proposedRaw, provider.id),
      diffSummary:    maskDiffLines(diffSummary, provider.id),
      validation:     maskDeep(validation, provider.id, { secrets }),
      changesApplied: changes.length,
      durationMs:     Date.now() - started,
    };
  }

  /**
   * Execute the full deploy pipeline.
   *
   * @param {object} provider
   * @param {Array}  changes
   * @param {object} context  — { userId, tenantId, reason?, strategyContext? }
   * @returns {Promise<DeploymentResult>}
   */
  async deploy(provider, changes, context = {}) {
    return this.#locked('deploy', provider, context, () => this.#deploy(provider, changes, context));
  }

  async #deploy(provider, changes, context) {
    const started   = Date.now();
    const filePath  = provider.getFilePath();
    const strategy  = provider.deploymentStrategy;
    const steps     = [];
    let   versionId = null;
    let   backupPath = null;
    let   error     = null;
    let   status    = 'failed';
    let   secrets   = secretsOf(provider.id, null, null, changes);

    const recordStep = (name, fn) => this.#step(steps, name, fn);

    try {
      // ── Step 1: Re-read file from disk ────────────────────────────────────
      let rawContent;
      await recordStep('Read file', async () => {
        rawContent = await this.#readFile(filePath);
        secrets = secretsOf(provider.id, rawContent, null, changes);
      });

      // ── Step 1a: Ownership check (R1 T5, decision 1) ──────────────────────
      // Dialplan files: only FS-ENRS-managed files (valid ownership marker) may be written. Customer, FreeSWITCH
      // sample, legacy and FS-CC files are view-only. Classified from the file ON DISK, never from the client;
      // stops before any backup or write. The refusal is audited by the catch block below.
      await this.#assertWritable(provider, filePath, rawContent, recordStep);

      // ── Step 1b: Drift / concurrent-edit check ────────────────────────────
      // If the caller sent the checksum they read at page-load time, verify
      // the file on disk still matches. A mismatch means someone edited the
      // file between load and deploy (direct disk edit or another admin).
      if (context.expectedChecksum) {
        await recordStep('Drift check', async () => {
          if (!checksumMatches(rawContent, context.expectedChecksum)) {
            throw driftError('Configuration changed outside the UI since you loaded this page. ' +
              'Reload the page to fetch the latest version before deploying.');
          }
        });
      }

      // ── Step 2: Parse ─────────────────────────────────────────────────────
      let parsed;
      await recordStep('Parse', async () => {
        parsed = provider.parse(rawContent);
      });

      // ── Step 3: Apply changes ─────────────────────────────────────────────
      // D4: a masked field the admin left as •••• keeps the value that is in the file now.
      let proposed;
      await recordStep('Apply changes', async () => {
        proposed = provider.applyChanges(parsed, restoreMaskedChanges(changes, parsed, rawContent, provider.id));
      });

      // ── Step 4: Validate ──────────────────────────────────────────────────
      let validation;
      await recordStep('Validate', async () => {
        validation = provider.validate(proposed);
        if (!validation.valid) {
          throw Object.assign(
            new Error(`Validation failed: ${validation.errors.join('; ')}`),
            { statusCode: 422 }
          );
        }
      });

      // ── Step 5: Serialize ─────────────────────────────────────────────────
      let proposedRaw;
      await recordStep('Serialize', async () => {
        proposedRaw = provider.serialize(proposed);
        secrets = secretsOf(provider.id, rawContent, proposedRaw, changes);
        // D4: never write •••• into a FreeSWITCH file (a masked value that could not be matched to the live one).
        if (hasMaskedSecret(proposedRaw, provider.id) || countMasks(proposedRaw) > countMasks(rawContent)) {
          throw Object.assign(new Error(MASKED_VALUE_MESSAGE), {
            status: 422, statusCode: 422, code: 'MASKED_VALUE_NOT_WRITTEN',
            httpBody: { error: MASKED_VALUE_MESSAGE, code: 'MASKED_VALUE_NOT_WRITTEN' },
          });
        }
      });

      // ── Step 6: Generate diff ─────────────────────────────────────────────
      let diffSummary;
      await recordStep('Generate diff', async () => {
        diffSummary = provider.diff(rawContent, proposedRaw);
      });

      // ── Step 7: Provider beforeDeploy hook ────────────────────────────────
      await recordStep('Pre-deploy hook', async () => {
        if (provider.beforeDeploy) await provider.beforeDeploy(proposed);
      });

      // ── Step 8: Backup ────────────────────────────────────────────────────
      await recordStep('Backup', async () => {
        backupPath = await backupManager.backup(provider.id, filePath);
      });

      // ── Step 9: Atomic write ──────────────────────────────────────────────
      // Write the file BEFORE creating the DB snapshot. This ensures the
      // DB record is only created when the new content is confirmed on disk.
      // If the write fails, no version row is created and the DB stays
      // consistent with the live file.
      await recordStep('Atomic write', async () => {
        await atomicWriter.write(filePath, proposedRaw);
      });

      // ── Step 10: Execute deployment strategy ──────────────────────────────
      for (const stratStep of strategy.steps) {
        await recordStep(stratStep.name, async () => {
          const result = await stratStep.execute(provider.driver, context.strategyContext);
          if (result && !result.success) {
            throw new Error(`${stratStep.name} returned failure: ${result.output}`);
          }
        });
      }

      // ── Step 11: Snapshot to DB ───────────────────────────────────────────
      // Created after the atomic write so is_active=true in the DB only when
      // the file on disk already matches xml_content.
      const checksumBefore = configChecksum(rawContent);
      const checksumAfter  = configChecksum(proposedRaw);
      // Flat providers supply c.key; hierarchical ops have no .key but always have c.op.
      const changedKeys    = changes.map(c => c.key ?? c.op).filter(Boolean);
      const deployMeta     = {
        durationMs:    null, // filled in at end
        strategy:      strategy.id,
        changedKeys,
        checksumBefore,
        checksumAfter,
        checksums:     checksumKind(),
        steps,
      };

      await recordStep('Create version snapshot', async () => {
        versionId = await versionManager.createVersion({
          tenantId:    context.tenantId,
          providerId:  provider.id,
          filePath,
          xmlContent:  proposedRaw,
          checksum:    checksumAfter,
          deployedBy:  context.userId,
          reason:      context.reason,
          backupPath,
          diffSummary,
          changedKeys,
          deployMeta:  maskDeep(deployMeta, provider.id, { secrets }),
        });
      });

      // ── Step 12: Verify ───────────────────────────────────────────────────
      let verification = { passed: true, checks: [] };
      await recordStep('Verify deployment', async () => {
        if (provider.verifyDeployment) {
          verification = await provider.verifyDeployment(provider.driver, changes);
        } else if (strategy.defaultVerify) {
          verification = await strategy.defaultVerify(provider.driver, changes, context.strategyContext);
        }
      });

      // ── Step 13: Provider afterDeploy hook ────────────────────────────────
      await recordStep('Post-deploy hook', async () => {
        if (provider.afterDeploy) await provider.afterDeploy({ versionId, verification });
      });

      status = 'success';

      // D4: the result goes to the browser and to the audit trail — masked.
      const result = maskDeep({
        success:        true,
        providerId:     provider.id,
        filePath,
        versionId,
        backupPath,
        checksumBefore,
        checksumAfter,
        checksums:     checksumKind(),
        changedKeys,
        diffSummary:    maskDiffLines(diffSummary, provider.id),
        verification,
        steps,
        durationMs:     Date.now() - started,
        deployedAt:     new Date().toISOString(),
      }, provider.id, { secrets });

      await auditLogger.log({
        tenantId:   context.tenantId,
        userId:     context.userId,
        providerId: provider.id,
        action:     'deploy',
        filePath,
        versionId,
        newValue:   { changedKeys, checksumAfter },
        oldValue:   { checksumBefore },
        status:     'success',
        durationMs: result.durationMs,
        backupPath,
        deployMeta: result,
      });

      return result;

    } catch (err) {
      error = maskError(err.message, { secrets, providerId: provider.id });
      err.message = error;
      if (err.httpBody?.error) err.httpBody = { ...err.httpBody, error };

      // Auto-restore from backup when the file was written but a later step
      // (typically reloadxml) failed. This prevents the filesystem and
      // FreeSWITCH from diverging. Only attempted when backupPath is known.
      if (backupPath) {
        try {
          if (!isFsEnrsRestorablePath(filePath)) throw new Error('not a file FS-ENRS manages; not restored');   // PR-E §6
          await backupManager.restore(backupPath, filePath);
          steps.push({
            name:        'Auto-restore from backup',
            status:      'ok',
            startedAt:   new Date().toISOString(),
            finishedAt:  new Date().toISOString(),
            output:      `Restored from ${backupPath}`,
            error:       null,
            durationMs:  0,
          });
        } catch (restoreErr) {
          console.error('[DeploymentManager] Auto-restore failed:', restoreErr.message);
          steps.push({
            name:        'Auto-restore from backup',
            status:      'failed',
            startedAt:   new Date().toISOString(),
            finishedAt:  new Date().toISOString(),
            output:      null,
            error:       restoreErr.message,
            durationMs:  0,
          });
        }
      }

      await auditLogger.log({
        tenantId:   context.tenantId,
        userId:     context.userId,
        providerId: provider.id,
        action:     'deploy',
        filePath,
        versionId,
        status:     'failed',
        error,
        durationMs: Date.now() - started,
        backupPath,
        deployMeta: maskDeep({ steps }, provider.id, { secrets }),
      });

      throw err;
    }
  }

  /**
   * Roll back to a previously deployed version.
   *
   * @param {object} provider
   * @param {number} versionId    — config_versions.id to restore
   * @param {object} context      — { userId, tenantId, reason? }
   * @returns {Promise<DeploymentResult>}
   */
  async rollback(provider, versionId, context = {}) {
    return this.#locked('rollback', provider, context, () => this.#rollback(provider, versionId, context));
  }

  async #rollback(provider, versionId, context) {
    const started  = Date.now();
    const filePath = provider.getFilePath();
    const strategy = provider.deploymentStrategy;
    const steps    = [];
    let   error    = null;
    let   backupPath = null;
    let   newVersionId = null;
    let   secrets  = [];

    const recordStep = (name, fn) => this.#step(steps, name, fn);

    try {
      // Load the target version from DB, scoped to this tenant to prevent
      // cross-tenant rollback by guessing a version ID.
      const targetVersion = await versionManager.getVersion(versionId, context.tenantId);
      if (!targetVersion) {
        throw Object.assign(
          new Error(`Version ${versionId} not found`),
          { statusCode: 404 }
        );
      }

      // Validate it belongs to this provider.
      if (targetVersion.provider_id !== provider.id) {
        throw Object.assign(
          new Error(`Version ${versionId} belongs to provider '${targetVersion.provider_id}', not '${provider.id}'`),
          { statusCode: 400 }
        );
      }

      // D4: the EXACT stored text (decrypted copy, or the plain text of a pre-D4 row). A version stored without
      // the key (masked only) is refused here — before any backup or write. Masked text is never deployed.
      let exactContent;
      await recordStep('Read stored version', async () => {
        exactContent = exactContentOf(targetVersion);
        secrets = secretsOf(provider.id, exactContent, null, null);
      });

      // Validate restored content before touching the filesystem.
      await recordStep('Validate restored content', async () => {
        const validation = provider.validate(
          provider.parse(exactContent)
        );
        if (!validation.valid) {
          throw new Error(`Restored content failed validation: ${validation.errors.join('; ')}`);
        }
      });

      // Read current file for checksum and backup.
      let rawCurrent;
      await recordStep('Read current file', async () => {
        rawCurrent = await this.#readFile(filePath);
        secrets = secretsOf(provider.id, exactContent, rawCurrent, null);
      });

      // R1 T5: the same ownership rule applies to rollback (file on disk, before backup/write).
      await this.#assertWritable(provider, filePath, rawCurrent, recordStep);

      const checksumBefore = configChecksum(rawCurrent);
      const checksumAfter  = configChecksum(exactContent);

      // Backup the current live file.
      await recordStep('Backup current file', async () => {
        backupPath = await backupManager.backup(provider.id, filePath);
      });

      // Atomic write — before DB snapshot so the version row only exists
      // when the content is confirmed on disk (matches deploy ordering).
      await recordStep('Atomic write', async () => {
        await atomicWriter.write(filePath, exactContent);
      });

      // Snapshot the rollback state in DB (after write, matching deploy order).
      await recordStep('Create version snapshot', async () => {
        newVersionId = await versionManager.createVersion({
          tenantId:    context.tenantId,
          providerId:  provider.id,
          filePath,
          xmlContent:  exactContent,
          checksum:    checksumAfter,
          deployedBy:  context.userId,
          reason:      context.reason ?? `Rollback to version ${versionId}`,
          backupPath,
          deployMeta:  { rollbackOf: versionId, strategy: strategy.id },
        });
      });

      // Execute strategy.
      for (const stratStep of strategy.steps) {
        await recordStep(stratStep.name, async () => {
          await stratStep.execute(provider.driver, context.strategyContext);
        });
      }

      const result = maskDeep({
        success:         true,
        providerId:      provider.id,
        filePath,
        versionId:       newVersionId,
        rolledBackFrom:  versionId,
        backupPath,
        checksumBefore,
        checksumAfter,
        checksums:     checksumKind(),
        steps,
        durationMs:      Date.now() - started,
        deployedAt:      new Date().toISOString(),
      }, provider.id, { secrets });

      await auditLogger.log({
        tenantId:   context.tenantId,
        userId:     context.userId,
        providerId: provider.id,
        action:     'rollback',
        filePath,
        versionId:  newVersionId,
        status:     'success',
        durationMs: result.durationMs,
        backupPath,
        deployMeta: result,
      });

      return result;

    } catch (err) {
      error = maskError(err.message, { secrets, providerId: provider.id });
      err.message = error;
      if (err.httpBody?.error) err.httpBody = { ...err.httpBody, error };

      await auditLogger.log({
        tenantId:   context.tenantId,
        userId:     context.userId,
        providerId: provider.id,
        action:     'rollback',
        filePath,
        status:     'failed',
        error,
        durationMs: Date.now() - started,
      });

      throw err;
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────────

  /**
   * PR-E: runs a deploy / rollback under the shared FreeSWITCH writer lock. A lock refusal (FS-CC is writing, no
   * flock, unsafe folder) happens before anything is read or written; it is audited here like any failed deploy.
   */
  async #locked(action, provider, context, fn) {
    const started = Date.now();
    try {
      return await withFsWriterLock(`Config Center ${action} (${provider.id})`, fn);
    } catch (err) {
      if (err?.name === 'FsWriterLockError') {
        await auditLogger.log({
          tenantId: context.tenantId, userId: context.userId, providerId: provider.id, action,
          filePath: provider.getFilePath(), status: 'failed', error: err.message, durationMs: Date.now() - started,
        }).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * R1 T5: refuse writes to dialplan files FS-ENRS does not manage.
   * D4-d: refuse writes to the file of a tenant SIP gateway (only the Gateways module writes those).
   * Other providers are unchanged.
   */
  async #assertWritable(provider, filePath, rawContent, recordStep) {
    const id = String(provider?.id ?? '');
    if (id.startsWith('gateway:') || isSipProfilePath(filePath)) {
      await recordStep('Ownership check', async () => {
        let gatewayNames;
        try {
          gatewayNames = await this.#loadGatewayNames();
        } catch {
          const message = 'Config Center could not check whether this file belongs to a tenant SIP gateway, so nothing was changed. Try again.';
          throw Object.assign(new Error(message), {
            status: 503, statusCode: 503, code: 'GATEWAY_OWNERSHIP_UNKNOWN',
            httpBody: { error: message, code: 'GATEWAY_OWNERSHIP_UNKNOWN' },
          });
        }
        const c = classifyFile(filePath, rawContent, { gatewayNames });
        if (c.owner === OWNER.ENRS_LEGACY || hasGatewayMarker(rawContent)) throw gatewayFileReadOnlyError(filePath);
      });
      return;
    }
    const isDialplan = id.startsWith('dialplan:') || isDialplanPath(filePath);
    if (!isDialplan) return;
    await recordStep('Ownership check', async () => {
      let entries;
      try {
        entries = provider.parse(rawContent).nodes?.filter((n) => n.type === 'extension' && n.enabled !== false);
      } catch { entries = undefined; }
      const c = classifyFile(filePath, rawContent, { entries });
      if (!c.writable) throw readOnlyError(filePath, c);
    });
  }

  async #readFile(filePath) {
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw Object.assign(
          new Error(`Config file not found: ${filePath}. Ensure FreeSWITCH is installed and FS_CONF_DIR is correct.`),
          { statusCode: 404 }
        );
      }
      throw err;
    }
  }

  async #step(steps, name, fn) {
    const start = Date.now();
    const entry = { name, status: 'pending', startedAt: new Date().toISOString(), finishedAt: null, output: null, error: null };
    steps.push(entry);
    try {
      const result = await fn();
      entry.status     = 'ok';
      entry.finishedAt = new Date().toISOString();
      entry.output     = result ? String(result).slice(0, 500) : null;
      entry.durationMs = Date.now() - start;
    } catch (err) {
      entry.status     = 'failed';
      entry.finishedAt = new Date().toISOString();
      entry.error      = err.message;
      entry.durationMs = Date.now() - start;
      throw err;
    }
  }
}

export const deploymentManager = new DeploymentManager();

/** 409 configuration_drift; the body carries the code (the frontend matches on it). */
function driftError(message) {
  return Object.assign(new Error(message), {
    status: 409, statusCode: 409, code: 'configuration_drift',
    httpBody: { error: message, code: 'configuration_drift' },
  });
}

export const MASKED_VALUE_MESSAGE =
  `A hidden value (${MASK}) cannot be written to the file. Leave a hidden field unchanged to keep its current ` +
  'value, or enter the new value in full.';

/** Secret values of the files and changes involved — scrubbed from error text and step output. */
function secretsOf(providerId, a, b, changes) {
  const out = new Set([...secretValuesOf(a, providerId), ...secretValuesOf(b, providerId)]);
  for (const c of Array.isArray(changes) ? changes : []) {
    if (c && typeof c.value === 'string' && c.value !== MASK && isSecretField(providerId, c.key)) out.add(c.value);
  }
  return [...out];
}
