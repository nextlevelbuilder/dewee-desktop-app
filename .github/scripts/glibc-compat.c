/*
 * Lets the Linux Device Broker load on Ubuntu 22.04 (glibc 2.35) while it is built on
 * Ubuntu 24.04, whose PipeWire 1.0 headers it needs.
 *
 * glibc 2.38 headers send strtol and sscanf, as C code built with _GNU_SOURCE calls them
 * (aws-lc, under the broker's TLS), to new symbols that older systems do not have. This
 * object, linked into the broker, defines those two itself and calls the functions glibc
 * has had all along. The only difference is that C23's "0b" binary prefix is not read.
 *
 * Built without _GNU_SOURCE, so the calls below are not sent back to the new symbols.
 */
#define _DEFAULT_SOURCE
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>

long __isoc23_strtol(const char *text, char **end, int base) {
  return strtol(text, end, base);
}

int __isoc23_sscanf(const char *text, const char *format, ...) {
  va_list args;
  va_start(args, format);
  int read = vsscanf(text, format, args);
  va_end(args);
  return read;
}
