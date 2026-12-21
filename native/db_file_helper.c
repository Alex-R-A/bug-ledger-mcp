#define _GNU_SOURCE
#define _DARWIN_C_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { HEADER_BYTES = 100 };

static int fail(const char *kind, int index, int error) {
  fprintf(stderr, "%s:%d:%d\n", kind, index, error);
  return 1;
}

static int write_all(int descriptor, const unsigned char *data, size_t length) {
  while (length > 0) {
    ssize_t written = write(descriptor, data, length);
    if (written < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (written == 0) return -1;
    data += (size_t)written;
    length -= (size_t)written;
  }
  return 0;
}

static int read_header(const char *path) {
  int descriptor = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW);
  if (descriptor < 0) return fail("OPEN", 0, errno);
  struct stat stat;
  if (fstat(descriptor, &stat) < 0) {
    int error = errno;
    close(descriptor);
    return fail("STAT", 0, error);
  }
  if (!S_ISREG(stat.st_mode)) {
    close(descriptor);
    return fail("NOT_REGULAR", 0, 0);
  }
  if (stat.st_nlink != 1) {
    close(descriptor);
    return fail("MULTIPLE_LINKS", 0, 0);
  }
  unsigned char header[HEADER_BYTES];
  ssize_t bytes;
  do bytes = pread(descriptor, header, sizeof(header), 0);
  while (bytes < 0 && errno == EINTR);
  int read_error = errno;
  if (close(descriptor) < 0 && bytes >= 0) return fail("CLOSE", 0, errno);
  if (bytes < 0) return fail("READ", 0, read_error);
  if (write_all(STDOUT_FILENO, header, (size_t)bytes) < 0)
    return fail("OUTPUT", 0, errno);
  return 0;
}

static int parse_identity(const char *text, uint64_t *value) {
  char *end = NULL;
  errno = 0;
  uintmax_t parsed = strtoumax(text, &end, 10);
  if (errno != 0 || end == text || *end != '\0' || parsed > UINT64_MAX) return -1;
  *value = (uint64_t)parsed;
  return 0;
}

static int secure_files(int argc, char **argv) {
  if (argc < 6 || (argc - 3) % 3 != 0) return fail("ARGUMENT", 0, 0);
  for (int argument = 3, index = 0; argument < argc; argument += 3, index++) {
    uint64_t expected_dev, expected_ino;
    if (parse_identity(argv[argument + 1], &expected_dev) < 0 ||
        parse_identity(argv[argument + 2], &expected_ino) < 0)
      return fail("ARGUMENT", index, 0);
    int descriptor = open(argv[argument],
      O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW);
    if (descriptor < 0) return fail("OPEN", index, errno);
    struct stat stat;
    if (fstat(descriptor, &stat) < 0) {
      int error = errno;
      close(descriptor);
      return fail("STAT", index, error);
    }
    if (!S_ISREG(stat.st_mode) || stat.st_nlink != 1 ||
        (uint64_t)stat.st_dev != expected_dev ||
        (uint64_t)stat.st_ino != expected_ino) {
      close(descriptor);
      return fail("CHANGED", index, 0);
    }
    // Restrict access without making a read-only file writable on the next open.
    if (fchmod(descriptor, stat.st_mode & (S_IRUSR | S_IWUSR)) < 0) {
      int error = errno;
      close(descriptor);
      return fail("CHMOD", index, error);
    }
    if (close(descriptor) < 0) return fail("CLOSE", index, errno);
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 3 || strcmp(argv[1], "1") != 0)
    return fail("PROTOCOL", 0, 0);
  if (strcmp(argv[2], "read-header") == 0 && argc == 4)
    return read_header(argv[3]);
  if (strcmp(argv[2], "secure") == 0)
    return secure_files(argc, argv);
  return fail("ARGUMENT", 0, 0);
}
