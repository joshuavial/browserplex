// Read-only window metadata observer: no titles, screenshots, Accessibility, Keychain,
// activation or permission requests. Owned PIDs are supplied by caller; output is counts only.
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>

static bool owns_pid(const char *csv, int pid) {
  while (*csv) {
    char *end = NULL;
    long value = strtol(csv, &end, 10);
    if (end == csv) return false;
    if (value == pid) return true;
    if (*end != ',') return false;
    csv = end + 1;
  }
  return false;
}
static bool contains(CFStringRef owner, CFStringRef text) {
  return owner && CFGetTypeID(owner) == CFStringGetTypeID() &&
    CFStringFind(owner, text, 0).location != kCFNotFound;
}
int main(int argc, char **argv) {
  const char *owned = argc > 1 ? argv[1] : "";
  CFArrayRef windows = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly |
    kCGWindowListExcludeDesktopElements, kCGNullWindowID);
  if (!windows) { fputs("Window metadata unavailable\n", stderr); return 2; }
  long own_count = 0, credential_count = 0, count = CFArrayGetCount(windows);
  for (CFIndex i = 0; i < count; i++) {
    CFDictionaryRef window = CFArrayGetValueAtIndex(windows, i);
    CFNumberRef pid_number = CFDictionaryGetValue(window, kCGWindowOwnerPID);
    int pid = -1;
    if (pid_number) CFNumberGetValue(pid_number, kCFNumberIntType, &pid);
    CFStringRef owner = CFDictionaryGetValue(window, kCGWindowOwnerName);
    if (owns_pid(owned, pid)) own_count++;
    if (contains(owner, CFSTR("SecurityAgent")) || contains(owner, CFSTR("CoreAuthUI")) ||
        contains(owner, CFSTR("SecurityUI"))) credential_count++;
  }
  printf("{\"readOnlyMetadata\":true,\"metadataEntries\":%ld,\"ownedOnscreenWindows\":%ld,\"credentialUiWindows\":%ld}\n",
    count, own_count, credential_count);
  CFRelease(windows);
  return 0;
}
