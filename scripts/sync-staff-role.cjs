const fs = require('node:fs');
const path = require('node:path');

const source = path.resolve(__dirname, '../crm/src/customer/staffRole.js');
const target = path.resolve(__dirname, '../functions/staff-role.js');
const read = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const definition = read(source).match(/^export (const normalizeRole = [\s\S]*?^\};)$/m)?.[1];
if (!definition) throw new Error('Definição de normalizeRole ausente no contrato do CRM.');

const expected = '// Gerado de crm/src/customer/staffRole.js por scripts/sync-staff-role.cjs.\n' +
  definition + '\n\nmodule.exports = {normalizeRole};\n';
if (process.argv.includes('--check')) {
  if (read(target) !== expected) {
    throw new Error('Cargos divergentes. Execute node scripts/sync-staff-role.cjs.');
  }
} else {
  fs.writeFileSync(target, expected);
}
