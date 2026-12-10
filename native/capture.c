#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <node_api.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#if defined(__linux__)
#include <linux/openat2.h>
#include <sys/syscall.h>
/* glibc before 2.32 has no SYS_openat2; the kernel headers still give its number. */
#if !defined(SYS_openat2) && defined(__NR_openat2)
#define SYS_openat2 __NR_openat2
#endif
#elif defined(__APPLE__)
#if !defined(O_RESOLVE_BENEATH) || !defined(O_NOFOLLOW_ANY) || !defined(ENOTCAPABLE)
#error "Ledger capture requires a macOS SDK with O_RESOLVE_BENEATH and O_NOFOLLOW_ANY."
#endif
#else
#error "Ledger native source capture supports only macOS and Linux."
#endif

static napi_value fail(napi_env env, const char *code, const char *message) {
  napi_throw_error(env, code, message);
  return NULL;
}

static napi_value fail_errno(napi_env env, const char *operation, int error) {
  const char *code = "NATIVE_CAPTURE_IO";
  if (error == ENOENT || error == ENOTDIR || error == ELOOP ||
      error == EXDEV || error == EAGAIN || error == ESTALE
#if defined(__APPLE__)
      || error == ENOTCAPABLE
#endif
  ) code = "NATIVE_CAPTURE_CHANGED";
  if (error == ENOSYS || error == EINVAL || error == ENOTSUP)
    code = "NATIVE_CAPTURE_UNSUPPORTED";
  char message[256];
  snprintf(message, sizeof(message), "%s: %s", operation, strerror(error));
  return fail(env, code, message);
}

static char *path_argument(napi_env env, napi_value value) {
  size_t length;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok ||
      length == 0 || length == SIZE_MAX) {
    fail(env, "NATIVE_CAPTURE_ARGUMENT", "Capture paths must be nonempty strings.");
    return NULL;
  }
  char *path = malloc(length + 1);
  if (path == NULL) {
    fail(env, "NATIVE_CAPTURE_IO", "Cannot allocate capture path.");
    return NULL;
  }
  size_t copied;
  if (napi_get_value_string_utf8(env, value, path, length + 1, &copied) != napi_ok ||
      copied != length || memchr(path, '\0', length) != NULL) {
    free(path);
    fail(env, "NATIVE_CAPTURE_ARGUMENT", "Capture paths must not contain NUL bytes.");
    return NULL;
  }
  return path;
}

static int relative_file_path(const char *path) {
  if (path[0] == '/') return 0;
  const char *component = path;
  for (const char *cursor = path;; cursor++) {
    if (*cursor != '/' && *cursor != '\0') continue;
    size_t length = (size_t)(cursor - component);
    if (length == 0 || (length == 1 && component[0] == '.') ||
        (length == 2 && component[0] == '.' && component[1] == '.')) return 0;
    if (*cursor == '\0') return 1;
    component = cursor + 1;
  }
}

static int open_root(const char *path) {
#if defined(__APPLE__)
  return open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY);
#else
  struct open_how how = {
    .flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC,
    .resolve = RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS,
  };
  return (int)syscall(SYS_openat2, AT_FDCWD, path, &how, sizeof(how));
#endif
}

static int open_source(int root, const char *path) {
#if defined(__APPLE__)
  return openat(root, path, O_RDONLY | O_NONBLOCK | O_CLOEXEC |
    O_RESOLVE_BENEATH | O_NOFOLLOW_ANY);
#else
  struct open_how how = {
    .flags = O_RDONLY | O_NONBLOCK | O_CLOEXEC,
    .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS,
  };
  return (int)syscall(SYS_openat2, root, path, &how, sizeof(how));
#endif
}

#if defined(__APPLE__)
static int constrained_open_supported(int root, const char *absolute_root) {
  // Older kernels may ignore unknown open flags. Both probes address only the
  // caller's own root; neither reads file data or changes the filesystem.
  int probe = openat(root, absolute_root, O_RDONLY | O_DIRECTORY | O_CLOEXEC |
    O_RESOLVE_BENEATH | O_NOFOLLOW_ANY);
  if (probe >= 0) { close(probe); return 0; }
  if (errno != ENOTCAPABLE) return 0;
  // A kernel recognizing O_NOFOLLOW_ANY rejects its conflicting O_NOFOLLOW.
  probe = openat(root, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC |
    O_NOFOLLOW_ANY | O_NOFOLLOW);
  if (probe >= 0) { close(probe); return 0; }
  return errno == EINVAL;
}
#endif

static napi_value open_validated_source(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value args[5];
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 4)
    return fail(env, "NATIVE_CAPTURE_ARGUMENT", "Expected root, relative path, root device and root inode.");

  uint64_t expected_dev, expected_ino;
  bool dev_lossless, ino_lossless;
  if (napi_get_value_bigint_uint64(env, args[2], &expected_dev, &dev_lossless) != napi_ok ||
      napi_get_value_bigint_uint64(env, args[3], &expected_ino, &ino_lossless) != napi_ok ||
      !dev_lossless || !ino_lossless)
    return fail(env, "NATIVE_CAPTURE_ARGUMENT", "Root identity must contain unsigned 64-bit BigInts.");

  char *root_path = path_argument(env, args[0]);
  if (root_path == NULL) return NULL;
  char *path = path_argument(env, args[1]);
  if (path == NULL) { free(root_path); return NULL; }
  if (root_path[0] != '/' || !relative_file_path(path)) {
    free(root_path); free(path);
    return fail(env, "NATIVE_CAPTURE_ARGUMENT", "Capture requires an absolute root and a canonical relative file path.");
  }

  int root = open_root(root_path);
  if (root < 0) {
    int error = errno;
    free(root_path); free(path);
    return fail_errno(env, "Cannot open capture root", error);
  }
  struct stat root_stat;
  if (fstat(root, &root_stat) < 0) {
    int error = errno;
    close(root); free(root_path); free(path);
    return fail_errno(env, "Cannot inspect capture root", error);
  }
  if (!S_ISDIR(root_stat.st_mode) || (uint64_t)root_stat.st_dev != expected_dev ||
      (uint64_t)root_stat.st_ino != expected_ino) {
    close(root); free(root_path); free(path);
    return fail(env, "NATIVE_CAPTURE_CHANGED", "Capture root identity changed.");
  }
#if defined(__APPLE__)
  if (!constrained_open_supported(root, root_path)) {
    close(root); free(root_path); free(path);
    return fail(env, "NATIVE_CAPTURE_UNSUPPORTED", "Kernel does not support the required constrained open flags.");
  }
#endif

  // The kernel resolves every component against this held directory, rejecting
  // symlinks and any resolution outside it. No pathname fallback is permitted.
  int file = open_source(root, path);
  int error = errno;
  close(root); free(root_path); free(path);
  if (file < 0) return fail_errno(env, "Cannot open capture source", error);

  napi_value result;
  if (napi_create_int32(env, file, &result) != napi_ok) {
    close(file);
    return fail(env, "NATIVE_CAPTURE_IO", "Cannot return capture descriptor.");
  }
  // The JavaScript caller owns the returned descriptor and closes it in finally.
  return result;
}

// The caller owns and verifies the directory descriptor. A relative open keeps
// a concurrent rename of the directory pathname from redirecting the append.
static napi_value open_private_log(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  int32_t directory;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, args[0], &directory) != napi_ok || directory < 0)
    return fail(env, "NATIVE_CAPTURE_ARGUMENT", "Expected a directory descriptor and log filename.");
  char *name = path_argument(env, args[1]);
  if (name == NULL) return NULL;
  if (strchr(name, '/') != NULL || !relative_file_path(name)) {
    free(name);
    return fail(env, "NATIVE_CAPTURE_ARGUMENT", "The log filename must be a single path component.");
  }
  int file;
  // Concurrent first creation returned transient ENOENT on macOS despite a
  // still-open, unchanged directory. Retry only that error, still relative to
  // the same descriptor and with no symlink following.
  for (int attempt = 0;; attempt++) {
    file = openat(directory, name, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW |
      O_NONBLOCK | O_CLOEXEC, 0600);
    if (file >= 0 || errno != ENOENT || attempt == 7) break;
  }
  int error = errno;
  free(name);
  if (file < 0) return fail_errno(env, "Cannot open diagnostic log", error);
  napi_value result;
  if (napi_create_int32(env, file, &result) != napi_ok) {
    close(file);
    return fail(env, "NATIVE_CAPTURE_IO", "Cannot return diagnostic log descriptor.");
  }
  return result;
}

static napi_value try_file_lock(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], result;
  int32_t descriptor;
  bool exclusive;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, args[0], &descriptor) != napi_ok || descriptor < 0 ||
      napi_get_value_bool(env, args[1], &exclusive) != napi_ok)
    return fail(env, "NATIVE_CAPTURE_ARGUMENT", "File locking requires a descriptor and a boolean mode.");
  int status = flock(descriptor, (exclusive ? LOCK_EX : LOCK_SH) | LOCK_NB);
  if (status != 0 && errno != EWOULDBLOCK && errno != EAGAIN)
    return fail_errno(env, "Cannot lock database identity guard", errno);
  if (napi_get_boolean(env, status == 0, &result) != napi_ok)
    return fail(env, "NATIVE_CAPTURE_IO", "Cannot return database identity lock result.");
  return result;
}

NAPI_MODULE_INIT() {
  napi_value open_function;
  if (napi_create_function(env, "openSource", NAPI_AUTO_LENGTH,
      open_validated_source, NULL, &open_function) != napi_ok ||
      napi_set_named_property(env, exports, "openSource", open_function) != napi_ok)
    return fail(env, "NATIVE_CAPTURE_IO", "Cannot initialize native source capture.");
  if (napi_create_function(env, "openPrivateLog", NAPI_AUTO_LENGTH,
      open_private_log, NULL, &open_function) != napi_ok ||
      napi_set_named_property(env, exports, "openPrivateLog", open_function) != napi_ok)
    return fail(env, "NATIVE_CAPTURE_IO", "Cannot initialize diagnostic log capture.");
  if (napi_create_function(env, "tryFileLock", NAPI_AUTO_LENGTH,
      try_file_lock, NULL, &open_function) != napi_ok ||
      napi_set_named_property(env, exports, "tryFileLock", open_function) != napi_ok)
    return fail(env, "NATIVE_CAPTURE_IO", "Cannot initialize database identity locking.");
  return exports;
}
