// macOS os.freemem() is low under load: keep service admission from refusing test runs.
process.env.ADMISSION_MIN_DISK_BYTES ??= '1'
process.env.ADMISSION_MIN_MEMORY_BYTES ??= '1'
