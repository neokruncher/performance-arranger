import process from 'node:process';

const [command = 'unknown', milestone = 'a later milestone'] = process.argv.slice(2);
console.error(`${command} is intentionally unavailable until ${milestone}.`);
process.exit(2);
