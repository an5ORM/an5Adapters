#!/usr/bin/env node
/**
 * Run the Kotlin adapter through its own Gradle manifest.
 *
 * The manifest is the file a Kotlin consumer resolves, so it has to be exercised rather
 * than read: `useJUnitPlatform()` without an engine, a wrong dependency scope or a broken
 * repository block all compile fine in review and fail on someone else's machine. Gradle
 * also compiles and runs the smoke (`check` depends on it), which is a different path from
 * the kotlinc gate — this one goes through the Java adapter as a resolved artifact.
 *
 * The Java runtime comes from the local Maven repository (`mvn -f java/pom.xml install`),
 * the same step a checkout takes; missing toolchains and an unreachable plugin repository
 * are reported as skips rather than failures, the way the other language gates degrade.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const javaDir = path.join(root, 'java');
const kotlinDir = path.join(root, 'kotlin');
const gradleWrapper = path.join(kotlinDir, 'gradlew');

function skip(reason) {
  console.log(`kotlin-gradle-build: ${reason}, skipping`);
  process.exit(0);
}

function command(binary, args, options = {}) {
  return execFileSync(binary, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
}

function isNetworkFailure(error) {
  const output = `${error.message || ''}${error.stdout || ''}${error.stderr || ''}`;
  return /Could not resolve|Could not download|Could not transfer|TransferFailedException|PluginResolutionException|Connection (refused|reset|timed out)|UnknownHost|No space left|Read timed out|timed? ?out|status code:\s*5\d\d/i.test(
    output,
  );
}

function gradleCommand() {
  if (fs.existsSync(gradleWrapper)) return gradleWrapper;
  const candidates = [process.env.GRADLE_HOME && path.join(process.env.GRADLE_HOME, 'bin', 'gradle'), 'gradle'].filter(
    Boolean,
  );
  for (const candidate of candidates) {
    try {
      command(candidate, ['-version']);
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

if (!fs.existsSync(path.join(kotlinDir, 'build.gradle.kts'))) {
  skip('no Kotlin Gradle manifest found');
}

const gradle = gradleCommand();
if (!gradle) skip('Gradle not installed');

const javac = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'javac') : 'javac';
try {
  command(javac, ['-version']);
} catch {
  skip('no JDK installed');
}

function newestMtime(entry) {
  if (!fs.existsSync(entry)) return 0;
  const stat = fs.statSync(entry);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let max = stat.mtimeMs;
  for (const child of fs.readdirSync(entry, { withFileTypes: true })) {
    const childMtime = newestMtime(path.join(entry, child.name));
    if (childMtime > max) max = childMtime;
  }
  return max;
}

// The Java sibling is resolved from ~/.m2 by `mavenLocal()`; install it when missing or older
// than the current Java sources, and let an unreachable repository degrade instead of failing.
const version = require(path.join(root, 'package.json')).version;
const mavenArtifactDir = path.join(
  os.homedir(),
  '.m2',
  'repository',
  'io',
  'github',
  'an5orm',
  'an5-adapters-java',
  version,
);
const installedPom = path.join(mavenArtifactDir, `an5-adapters-java-${version}.pom`);
const installedJar = path.join(mavenArtifactDir, `an5-adapters-java-${version}.jar`);
const javaSourceMtime = Math.max(
  newestMtime(path.join(javaDir, 'pom.xml')),
  newestMtime(path.join(javaDir, 'src', 'main', 'java')),
);
const installed =
  fs.existsSync(installedPom) &&
  fs.existsSync(installedJar) &&
  fs.statSync(installedJar).mtimeMs >= javaSourceMtime;
if (!installed) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      command('mvn', ['-B', '-f', path.join(javaDir, 'pom.xml'), 'install', '-DskipTests'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      if (attempt < 2 && isNetworkFailure(error)) {
        continue;
      }
      if (isNetworkFailure(error)) skip('Maven repository unreachable while installing the Java adapter');
      if (error.stdout) process.stderr.write(error.stdout);
      if (error.stderr) process.stderr.write(error.stderr);
      throw error;
    }
  }
  if (lastError) throw lastError;
}

try {
  // The version is printed because the Test task's rules differ across Gradle majors, and
  // a failure without it cannot be told from a broken manifest.
  const version = (command(gradle, ['-version']).match(/^Gradle .*$/m) || ['unknown'])[0];
  console.log(`kotlin-gradle-build: ${gradle} (${version})`);
  command(gradle, ['build', '--console=plain', '--no-daemon'], { cwd: kotlinDir });
} catch (error) {
  if (isNetworkFailure(error)) skip('Gradle plugin repository unreachable');
  process.stderr.write(error.stderr || error.message || String(error));
  process.exit(1);
}

console.log('kotlin-gradle-build: gradle build passed');
