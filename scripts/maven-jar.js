const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAVEN_MIRRORS = [
  'https://maven-central.storage-download.googleapis.com/maven2',
  'https://repo1.maven.org/maven2',
  'https://repo.maven.apache.org/maven2',
];

function toArtifactPath(urlOrPath) {
  const match = /^https?:\/\/[^/]+\/maven2\/(.+)$/.exec(urlOrPath);
  return match ? match[1] : urlOrPath.replace(/^\/+/, '');
}

/**
 * Download a JAR from Maven Central (with mirror fallback) into `libDir`.
 */
function ensureMavenJar(libDir, urlOrPath, { required = false, label = 'maven-jar' } = {}) {
  fs.mkdirSync(libDir, { recursive: true });
  const artifactPath = toArtifactPath(urlOrPath);
  const jarName = path.basename(artifactPath);
  const jarPath = path.join(libDir, jarName);
  if (fs.existsSync(jarPath) && fs.statSync(jarPath).size > 0) {
    return jarPath;
  }

  let lastErr = null;
  for (const base of MAVEN_MIRRORS) {
    const mirrorUrl = `${base}/${artifactPath}`;
    const tmpJar = `${jarPath}.tmp-${process.pid}`;
    try {
      console.log(`${label}: fetching ${jarName} from ${new URL(base).hostname}`);
      execFileSync('curl', ['-fsSL', '--retry', '2', '--retry-all-errors', '-o', tmpJar, mirrorUrl], {
        stdio: 'inherit',
      });
      if (!fs.existsSync(tmpJar) || fs.statSync(tmpJar).size === 0) {
        throw new Error(`Downloaded empty file for ${jarName}`);
      }
      fs.renameSync(tmpJar, jarPath);
      return jarPath;
    } catch (err) {
      lastErr = err;
      try {
        fs.rmSync(tmpJar, { force: true });
      } catch {}
    }
  }

  if (required) {
    throw lastErr || new Error(`Failed to fetch ${jarName} from Maven mirrors`);
  }
  return null;
}

module.exports = { ensureMavenJar };
