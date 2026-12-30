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
buildCommands(userEnvironment).parseAsync();
