// Generate VAPID keys for owner Web Push. Run locally; keys print only to
// your terminal. Never commit the private key.
//   npm run vapid
import { generateKeyPairSync } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pubJwk = publicKey.export({ format: 'jwk' });
const privJwk = privateKey.export({ format: 'jwk' });
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const uncompressed = Buffer.concat([
  Buffer.from([0x04]),
  Buffer.from(pubJwk.x, 'base64url'),
  Buffer.from(pubJwk.y, 'base64url'),
]);

console.log('VAPID keys generated. Set them up (private key stays secret):\n');
console.log('1. Add to wrangler.toml under [vars]:');
console.log(`   VAPID_PUBLIC_KEY = "${b64url(uncompressed)}"`);
console.log('\n2. Store the private key and subject as Worker secrets:');
console.log('   npx wrangler secret put VAPID_PRIVATE_KEY');
console.log(`   (paste when prompted: ${privJwk.d})`);
console.log('   npx wrangler secret put VAPID_SUBJECT');
console.log('   (paste e.g. mailto:you@example.com)');
console.log('\n3. Redeploy: npm run deploy');
console.log('4. In Carnival: Agents tab -> Enable notifications on this device.');
console.log('\nDo not commit or share the private key.');
