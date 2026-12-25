/** Shared runtime defaults for SFTP settings. */
export const TRANSFER_DEFAULTS = Object.freeze({
  sftpMaxConcurrentTransfers: 4, sftpBatchMaxFiles: 50, sftpBatchMaxMB: 256,
  sftpUploadWriteConcurrency: 64, sftpUploadChunkSizeBytes: 32768,
  sftpDownloadReadConcurrency: 8,
  sftpReadMaxKB: 128,
  sftpWalkCap: 100000,
});
