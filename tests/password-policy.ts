import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { NextApiRequest, NextApiResponse } from 'next';
import { handleRegister } from '../lib/authHandlers';
import {
  MIN_PASSWORD_LENGTH,
  PASSWORD_TOO_SHORT_MESSAGE,
  passwordIsTooShort,
} from '../lib/passwordPolicy';

const require = createRequire(import.meta.url);
const mobile = require('../mobile/src/lib/passwordPolicy.ts') as typeof import('../mobile/src/lib/passwordPolicy');

assert.equal(MIN_PASSWORD_LENGTH, 10);
assert.equal(mobile.MIN_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH);
assert.equal(PASSWORD_TOO_SHORT_MESSAGE, 'Password must be at least 10 characters.');
assert.equal(mobile.PASSWORD_TOO_SHORT_MESSAGE, PASSWORD_TOO_SHORT_MESSAGE);
assert.equal(passwordIsTooShort('123456789'), true);
assert.equal(passwordIsTooShort('1234567890'), false);
assert.equal(mobile.newPasswordLengthError('123456789'), PASSWORD_TOO_SHORT_MESSAGE);
assert.equal(mobile.newPasswordLengthError('1234567890'), null);
assert.equal(mobile.newPasswordLengthError(''), PASSWORD_TOO_SHORT_MESSAGE);

function listSources(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSources(fullPath));
      continue;
    }
    if (/\.(tsx?|jsx?)$/.test(entry.name)) files.push(fullPath);
  }
  return files;
}

const registerScreen = readFileSync('mobile/src/screens/RegisterScreen.tsx', 'utf8');
assert.match(registerScreen, /newPasswordLengthError/);
assert.doesNotMatch(registerScreen, /length\s*<\s*6/);
assert.doesNotMatch(registerScreen, /at least 6/);

const loginScreen = readFileSync('mobile/src/screens/LoginScreen.tsx', 'utf8');
assert.doesNotMatch(loginScreen, /length\s*<\s*[0-9]+/);
assert.doesNotMatch(loginScreen, /at least [0-9]+ characters/);
assert.doesNotMatch(loginScreen, /newPasswordLengthError|MIN_PASSWORD_LENGTH/);

for (const file of listSources('mobile/src')) {
  const source = readFileSync(file, 'utf8');
  assert.doesNotMatch(source, /at least [1-9] characters/, file);
  assert.doesNotMatch(source, /password\.length\s*<\s*[1-9]\b/, file);
}

const handlers = readFileSync('lib/authHandlers.ts', 'utf8');
assert.match(handlers, /MIN_PASSWORD_LENGTH/);
assert.match(handlers, /PASSWORD_TOO_SHORT_MESSAGE/);
assert.doesNotMatch(handlers, /password\.length\s*<\s*10/);

const home = readFileSync('pages/index.tsx', 'utf8');
assert.match(home, /minLength=\{authMode === 'register' \? MIN_PASSWORD_LENGTH : undefined\}/);
assert.match(home, /PASSWORD_TOO_SHORT_MESSAGE/);
assert.doesNotMatch(home, /minLength=\{[0-9]+\}/);

function createResponse() {
  let statusCode = 0;
  let jsonBody: { ok?: boolean; error?: string } | undefined;
  const res = {
    setHeader() {
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: { ok?: boolean; error?: string }) {
      jsonBody = body;
      return res;
    },
  };
  return {
    res: res as unknown as NextApiResponse,
    result() {
      return { statusCode, jsonBody };
    },
  };
}

const nine = createResponse();
let registerCalls = 0;
await handleRegister(
  { method: 'POST', body: { email: 'ada@example.com', password: '123456789' } } as NextApiRequest,
  nine.res,
  {
    registerUser: async () => {
      registerCalls += 1;
      throw new Error('should not register a short password');
    },
    generateToken: () => {
      throw new Error('should not sign');
    },
  },
);
assert.equal(nine.result().statusCode, 400);
assert.equal(nine.result().jsonBody?.error, PASSWORD_TOO_SHORT_MESSAGE);
assert.equal(registerCalls, 0);

const ten = createResponse();
await handleRegister(
  { method: 'POST', body: { email: 'ada@example.com', password: '1234567890' } } as NextApiRequest,
  ten.res,
  {
    registerUser: async () => {
      registerCalls += 1;
      return { error: 'stopped after the length check' };
    },
    generateToken: () => {
      throw new Error('should not sign');
    },
  },
);
assert.equal(registerCalls, 1);
assert.equal(ten.result().statusCode, 400);
assert.equal(ten.result().jsonBody?.error, 'stopped after the length check');

console.log('password policy tests passed');
