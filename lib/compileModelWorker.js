import { parentPort, workerData } from 'node:worker_threads'
import compileModel from './compileModel.js'

try {
  const { model, sourceFiles, configurationFiles, skippedConfigurationFiles, compilerRoot } =
    await compileModel(workerData.projectRoot, workerData.workspaceRoots, {
      trusted: workerData.trusted
    })
  parentPort.postMessage({
    model: JSON.stringify(model),
    sourceFiles,
    configurationFiles,
    skippedConfigurationFiles,
    compilerRoot
  })
} catch (error) {
  parentPort.postMessage({
    error: {
      name: error.name,
      message: error.message,
      stack: error.stack,
      code: error.code
    }
  })
}
