#!/usr/bin/env node
/* istanbul ignore file */

import { configDotenv } from 'dotenv';
import { homedir, tmpdir } from 'os';

import buildCommands from './build-commands';

// must be read before dotenv adds the variables of the project
const userEnvironment = {
  variables: { ...process.env },
  homeDirectory: homedir(),
  temporaryDirectory: tmpdir(),
};

configDotenv();

// Some builds of Node.js trust the certificates of these variables: only the user can set them
['SSL_CERT_FILE', 'SSL_CERT_DIR']
  .filter(name => !(name in userEnvironment.variables))
  .forEach(name => delete process.env[name]);

buildCommands(userEnvironment).parseAsync();
