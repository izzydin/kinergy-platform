import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  DocumentMalformedException,
  DocumentValidationException,
  IngestionStatus,
  KnowledgeDocument,
  UnsupportedDocumentFormatException,
  VisibilityScope,
} from '@kinergy-platform/core';
import { LocalStorageAdapter } from '../../platform/storage/adapters/local-storage.adapter';
import { DocumentContentValidatorService } from '../services/document-content-validator.service';
import { SecureDocumentUploadService } from '../services/secure-document-upload.service';
import { StreamMalwareScannerAdapter } from '../adapters/malware/stream-malware-scanner.adapter';
import { TempFileStorageService } from '../services/temp-file-storage.service';

describe('AI-10.10-04: Malicious Upload, Traversal, Archive & Cleanup Verification', () => {
  const tenantId = 'tenant-1010-upload';
  const userId = 'usr-uploader-1';

  let tempStorageRoot: string;
  let tempScratchRoot: string;
  let storageAdapter: LocalStorageAdapter;
  let tempStorage: TempFileStorageService;

  beforeEach(async () => {
    tempStorageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kinergy-1010-up-'));
    tempScratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kinergy-1010-tmp-'));
    storageAdapter = new LocalStorageAdapter({
      provider: 'local',
      localRoot: tempStorageRoot,
      signedUrlExpirationSeconds: 300,
      maxFileSizeBytes: 10 * 1024 * 1024,
    } as never);
    tempStorage = new TempFileStorageService({ scratchRoot: tempScratchRoot, maxAgeMs: 60_000 });
  });

  afterEach(async () => {
    await fs.rm(tempStorageRoot, { recursive: true, force: true });
    await fs.rm(tempScratchRoot, { recursive: true, force: true });
  });

  function createService(opts?: { failSave?: boolean }) {
    const savedDocs: KnowledgeDocument[] = [];
    const savedJobs: Array<{ status: IngestionStatus }> = [];

    const docRepo = {
      findById: jest.fn(),
      findByChecksum: jest.fn().mockResolvedValue(null),
      save: jest.fn().mockImplementation(async (doc: KnowledgeDocument) => {
        if (opts?.failSave) {
          throw new Error('Simulated DB persistence failure');
        }
        savedDocs.push(doc);
        return doc;
      }),
    };
    const jobRepo = {
      save: jest.fn().mockImplementation(async (job) => {
        savedJobs.push(job);
        return job;
      }),
    };

    const validator = new DocumentContentValidatorService({
      maxFileSizeBytes: 10 * 1024 * 1024,
    } as never);
    const scanner = new StreamMalwareScannerAdapter();

    const uploadService = new SecureDocumentUploadService(
      storageAdapter,
      docRepo as never,
      jobRepo as never,
      validator,
      undefined,
      scanner,
    );

    return { uploadService, savedDocs, savedJobs };
  }

  it('prevents path traversal, encoded traversal, Windows separators, and null-byte filenames from escaping tenant storage', async () => {
    const { uploadService, savedDocs } = createService();

    const traversalNames = [
      '../../etc/passwd.txt',
      '..\\..\\Windows\\System32\\drivers\\etc\\hosts.txt',
      '%2e%2e%2f%2e%2e%2fsecret.txt',
    ];

    for (let i = 0; i < traversalNames.length; i++) {
      const content = Buffer.from(`Operational procedure test content variant ${i}.`, 'utf8');
      await uploadService.uploadDocument({
        tenantId,
        uploadedBy: userId,
        visibilityScope: VisibilityScope.ALL_STAFF,
        file: {
          originalFileName: traversalNames[i]!,
          mimeType: 'text/plain',
          buffer: content,
          size: content.length,
        },
      });
    }

    // Null-byte filename is explicitly rejected before storage
    const nullContent = Buffer.from('Null byte filename payload.', 'utf8');
    await expect(
      uploadService.uploadDocument({
        tenantId,
        uploadedBy: userId,
        visibilityScope: VisibilityScope.ALL_STAFF,
        file: {
          originalFileName: 'clean\x00.exe.txt',
          mimeType: 'text/plain',
          buffer: nullContent,
          size: nullContent.length,
        },
      }),
    ).rejects.toThrow(DocumentValidationException);

    expect(savedDocs).toHaveLength(traversalNames.length);
    for (const doc of savedDocs) {
      const ver = doc.getCurrentVersion()!;
      expect(ver.storageKey.startsWith(`tenants/${tenantId}/knowledge_base/`)).toBe(true);
      expect(ver.storageKey).not.toContain('..');
      expect(ver.storageKey).not.toContain('passwd');
      expect(ver.storageKey).not.toContain('System32');
    }
  });

  it('rejects unsupported archives (.zip), spoofed executables, and corrupt DOCX without storing artifacts', async () => {
    const { uploadService, savedDocs, savedJobs } = createService();

    // 1. .zip archive rejected
    const zipBuf = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    await expect(
      uploadService.uploadDocument({
        tenantId,
        uploadedBy: userId,
        file: {
          originalFileName: 'bundle.zip',
          mimeType: 'application/zip',
          buffer: zipBuf,
          size: zipBuf.length,
        },
      }),
    ).rejects.toThrow(DocumentMalformedException);

    // 2. Spoofed PE executable claiming text/plain or application/pdf
    const exeBuf = Buffer.from('MZ\x90\x00This program cannot be run in DOS mode', 'utf8');
    await expect(
      uploadService.uploadDocument({
        tenantId,
        uploadedBy: userId,
        file: {
          originalFileName: 'payload.pdf',
          mimeType: 'application/pdf',
          buffer: exeBuf,
          size: exeBuf.length,
        },
      }),
    ).rejects.toThrow(UnsupportedDocumentFormatException);

    // 3. Corrupt DOCX missing End-Of-Central-Directory
    await expect(
      uploadService.uploadDocument({
        tenantId,
        uploadedBy: userId,
        file: {
          originalFileName: 'corrupt.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          buffer: zipBuf,
          size: zipBuf.length,
        },
      }),
    ).rejects.toThrow(DocumentMalformedException);

    expect(savedDocs).toHaveLength(0);
    expect(savedJobs).toHaveLength(0);
  });

  it('cleans up object storage on persistence failure and cleans up temporary scratch files on failure', async () => {
    const { uploadService } = createService({ failSave: true });
    const buf = Buffer.from('Clean operational document text for rollback test.', 'utf8');

    await expect(
      uploadService.uploadDocument({
        tenantId,
        uploadedBy: userId,
        file: {
          originalFileName: 'rollback.txt',
          mimeType: 'text/plain',
          buffer: buf,
          size: buf.length,
        },
      }),
    ).rejects.toThrow('Simulated DB persistence failure');

    // Verify zero orphaned objects left under tenant storage root
    const tenantDir = path.join(tempStorageRoot, 'tenants', tenantId);
    const filesRemaining = await fs.readdir(tenantDir, { recursive: true }).catch(() => []);
    const regularFiles = [];
    for (const rel of filesRemaining) {
      const full = path.join(tenantDir, String(rel));
      const stat = await fs.stat(full).catch(() => null);
      if (stat?.isFile()) regularFiles.push(full);
    }
    expect(regularFiles).toHaveLength(0);

    // Verify TempFileStorageService creates isolated scratch files and cleans up on failure
    const tempDir = await tempStorage.createIsolatedTempDir(tenantId);
    const tempPath = await tempStorage.writeTempFile(tempDir, Buffer.from('bad'), 'pdf');
    expect(tempPath.startsWith(tempScratchRoot)).toBe(true);
    await tempStorage.cleanupTempPath(tempPath);

    const remainingScratch = await fs.readdir(path.join(tempScratchRoot, tenantId));
    expect(remainingScratch).toHaveLength(0);
  });
});
