import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
    console.error('usage: node scripts/set-app-id.mjs <configXmlPath>');
    process.exit(1);
}

const rules = [
    ['TIZEN_PACKAGE_ID', /^[A-Za-z0-9]{10}$/, 'exactly 10 characters [A-Za-z0-9]'],
    ['TIZEN_APP_NAME', /^[A-Za-z0-9]+$/, 'one or more characters [A-Za-z0-9]'],
    ['TIZEN_DISPLAY_NAME', /^[^\r\n]+$/, 'non-empty text on a single line']
];

const values = {};
for (const [name, pattern, expected] of rules) {
    const value = process.env[name];
    if (!value) {
        console.error(`${name} is not set (expected ${expected})`);
        process.exit(1);
    }
    if (!pattern.test(value)) {
        console.error(`${name} is invalid (expected ${expected})`);
        process.exit(1);
    }
    values[name] = value;
}

const version = process.env.TIZEN_APP_VERSION;
if (version !== undefined && version !== '' && !/^\d+\.\d+\.\d+$/.test(version)) {
    console.error('TIZEN_APP_VERSION is invalid (expected MAJOR.MINOR.PATCH digits)');
    process.exit(1);
}

const escapeXml = (text) => text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

let xml = fs.readFileSync(file, 'utf8');
const idPattern = /(<tizen:application\b[^>]*?\bid=")[^"]*(")/;
const packagePattern = /(<tizen:application\b[^>]*?\bpackage=")[^"]*(")/;
const namePattern = /(<name>)[^<]*(<\/name>)/;

for (const pattern of [idPattern, packagePattern, namePattern]) {
    if (!pattern.test(xml)) {
        console.error(`config.xml has no match for ${pattern}`);
        process.exit(1);
    }
}

xml = xml
    .replace(idPattern, (m, a, b) => a + values.TIZEN_PACKAGE_ID + '.' + values.TIZEN_APP_NAME + b)
    .replace(packagePattern, (m, a, b) => a + values.TIZEN_PACKAGE_ID + b)
    .replace(namePattern, (m, a, b) => a + escapeXml(values.TIZEN_DISPLAY_NAME) + b);

if (version) {
    const versionPattern = /(<widget\b[^>]*?\bversion=")[^"]*(")/;
    if (!versionPattern.test(xml)) {
        console.error(`config.xml has no match for ${versionPattern}`);
        process.exit(1);
    }
    xml = xml.replace(versionPattern, (m, a, b) => a + version + b);
}

fs.writeFileSync(file, xml);
