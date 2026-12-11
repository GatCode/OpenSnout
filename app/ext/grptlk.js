const hex = b => [...b].map(x => x.toString(16).padStart(2, '0').toUpperCase()).join(' ');

export default {
  name: 'GRPTLK extension',
  about: 'Group talk: BIG with vendor codec 0xFF (company 0xFFFF), 24-byte SDUs every 5 ms. Decodes bytes 0–19 as LC3plus 16 kHz, 5 ms and shows the 4-byte trailer in Details.',
  match: s => s.big?.base?.subgroups?.some(g => g.codecId === 0xff && /company 0xffff/.test(g.codecName)) && s.observed.sduBytes === 24 && s.observed.sduIntervalUs === 5000,
  codec: () => ({ codec: 'LC3plus', sampleRate: 16000, frameUs: 5000, octets: 20, hr: false, reason: 'GRPTLK: 24-byte SDUs hold a 20-byte LC3plus 16 kHz, 5 ms frame and a 4-byte vendor trailer.' }),
  frame: sdu => sdu.subarray(0, 20),
  fields: (sdu, stream, F) => sdu.length === 24 ? [F('GRPTLK', 'LC3plus frame + trailer', 0, 24, [F('LC3plus Frame', '20 bytes', 0, 20), F('Vendor Trailer', hex(sdu.subarray(20)), 20, 4)])] : [],
};
