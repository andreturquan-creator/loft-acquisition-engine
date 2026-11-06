/**
 * Symmetric encryption for provider credentials at rest.
 *
 * The application layer encrypts before persisting and decrypts only right
 * before a provider call, so a database snapshot never contains a usable token.
 */
export interface TokenCipher {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}
