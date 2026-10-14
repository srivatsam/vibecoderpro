// Opt-in publisher build; never used by the unsigned community workflow.
const base = require('./electron-builder.cjs');
if (!process.env.VIBECODERPRO_WINDOWS_CERT_SUBJECT) {
  throw new Error('Set VIBECODERPRO_WINDOWS_CERT_SUBJECT to your own certificate subject.');
}
module.exports = {
  ...base,
  directories: { ...base.directories, output: 'dist/community-windows-signed' },
  forceCodeSigning: true,
  win: {
    ...base.win,
    signExecutable: true,
    signtoolOptions: {
      certificateSubjectName: process.env.VIBECODERPRO_WINDOWS_CERT_SUBJECT,
      signingHashAlgorithms: ['sha256'],
    },
  },
};
