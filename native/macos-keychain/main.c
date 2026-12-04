#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { key_length = 16 };

enum {
  exit_success = 0,
  exit_missing = 2,
  exit_unavailable = 3,
  exit_malformed = 4,
};

static int status_exit_code(OSStatus status) {
  if (status == errSecItemNotFound) return exit_missing;
  if (status == errSecAuthFailed || status == errSecInteractionNotAllowed ||
      status == errSecNoSuchKeychain || status == errSecNotAvailable ||
      status == errSecUserCanceled || status == errSecInteractionRequired ||
      status == errSecMissingEntitlement || status == errSecNoAccessForItem ||
      status == errSecRestrictedAPI) {
    return exit_unavailable;
  }
  return exit_malformed;
}

static CFStringRef make_string(const char *value) {
  return CFStringCreateWithCString(kCFAllocatorDefault, value, kCFStringEncodingUTF8);
}

static CFDictionaryRef make_query(const char *service_name, const char *account_name,
                                  bool return_data) {
  CFStringRef service = make_string(service_name);
  CFStringRef account = make_string(account_name);
  if (service == NULL || account == NULL) {
    if (service != NULL) CFRelease(service);
    if (account != NULL) CFRelease(account);
    return NULL;
  }
  const void *keys[] = {kSecClass, kSecAttrService, kSecAttrAccount, kSecMatchLimit,
                        kSecReturnData};
  const void *values[] = {kSecClassGenericPassword, service, account, kSecMatchLimitOne,
                          return_data ? kCFBooleanTrue : kCFBooleanFalse};
  CFDictionaryRef query = CFDictionaryCreate(kCFAllocatorDefault, keys, values,
                                              sizeof(keys) / sizeof(keys[0]),
                                              &kCFTypeDictionaryKeyCallBacks,
                                              &kCFTypeDictionaryValueCallBacks);
  CFRelease(service);
  CFRelease(account);
  return query;
}

static char *base64_encode(const uint8_t *bytes, size_t length) {
  static const char alphabet[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const size_t output_length = (length + 2) / 3 * 4;
  char *encoded = malloc(output_length + 1);
  if (encoded == NULL) return NULL;
  size_t input = 0;
  size_t output = 0;
  while (input < length) {
    const size_t remaining = length - input;
    const uint32_t first = bytes[input++];
    const uint32_t second = remaining > 1 ? bytes[input++] : 0;
    const uint32_t third = remaining > 2 ? bytes[input++] : 0;
    encoded[output++] = alphabet[(first >> 2) & 0x3f];
    encoded[output++] = alphabet[((first & 0x03) << 4) | ((second >> 4) & 0x0f)];
    encoded[output++] = remaining > 1 ? alphabet[((second & 0x0f) << 2) | ((third >> 6) & 0x03)] : '=';
    encoded[output++] = remaining > 2 ? alphabet[third & 0x3f] : '=';
  }
  encoded[output] = '\0';
  return encoded;
}

static int write_base64(CFDataRef data) {
  const uint8_t *bytes = CFDataGetBytePtr(data);
  const size_t length = (size_t)CFDataGetLength(data);
  if (bytes == NULL || length == 0) return exit_malformed;
  char *encoded = base64_encode(bytes, length);
  if (encoded == NULL) return exit_malformed;
  const int result = printf("%s\n", encoded) >= 0 && fflush(stdout) == 0 ? exit_success : exit_malformed;
  free(encoded);
  return result;
}

static int read_key(const char *service_name, const char *account_name) {
  CFDictionaryRef query = make_query(service_name, account_name, true);
  if (query == NULL) return exit_malformed;
  CFTypeRef result = NULL;
  const OSStatus status = SecItemCopyMatching(query, &result);
  CFRelease(query);
  if (status != errSecSuccess) return status_exit_code(status);
  if (result == NULL || CFGetTypeID(result) != CFDataGetTypeID()) {
    if (result != NULL) CFRelease(result);
    return exit_malformed;
  }
  const int exit_code = write_base64((CFDataRef)result);
  CFRelease(result);
  return exit_code;
}

static int create_key(const char *service_name, const char *account_name) {
  uint8_t bytes[key_length];
  if (SecRandomCopyBytes(kSecRandomDefault, key_length, bytes) != errSecSuccess) {
    return exit_unavailable;
  }
  char *password = base64_encode(bytes, key_length);
  if (password == NULL) return exit_malformed;
  CFDataRef data = CFDataCreate(kCFAllocatorDefault, (const uint8_t *)password,
                                (CFIndex)strlen(password));
  free(password);
  CFStringRef service = make_string(service_name);
  CFStringRef account = make_string(account_name);
  if (data == NULL || service == NULL || account == NULL) {
    if (data != NULL) CFRelease(data);
    if (service != NULL) CFRelease(service);
    if (account != NULL) CFRelease(account);
    return exit_malformed;
  }
  const void *keys[] = {kSecClass, kSecAttrService, kSecAttrAccount, kSecValueData};
  const void *values[] = {kSecClassGenericPassword, service, account, data};
  CFDictionaryRef attributes = CFDictionaryCreate(kCFAllocatorDefault, keys, values,
                                                   sizeof(keys) / sizeof(keys[0]),
                                                   &kCFTypeDictionaryKeyCallBacks,
                                                   &kCFTypeDictionaryValueCallBacks);
  CFRelease(service);
  CFRelease(account);
  CFRelease(data);
  if (attributes == NULL) return exit_malformed;
  const OSStatus status = SecItemAdd(attributes, NULL);
  CFRelease(attributes);
  if (status == errSecDuplicateItem) return read_key(service_name, account_name);
  if (status != errSecSuccess) return status_exit_code(status);
  // Read the value back so create and read use exactly the same output path.
  return read_key(service_name, account_name);
}

int main(int argc, char **argv) {
  if (argc != 4 || argv[2][0] == '\0' || argv[3][0] == '\0') return exit_malformed;
  if (strcmp(argv[1], "read") == 0) return read_key(argv[2], argv[3]);
  if (strcmp(argv[1], "create") == 0) return create_key(argv[2], argv[3]);
  return exit_malformed;
}
