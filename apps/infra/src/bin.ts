import { App } from 'aws-cdk-lib'
import { PROVIDERS, readConfig } from './config.js'
import { ServerlessStack } from './serverless-stack.js'
import { TagStack } from './stack.js'

const app = new App()
for (const provider of PROVIDERS) {
  new TagStack(app, `LearnnTag-${provider}`, { config: readConfig(app.node, provider) })
}
new ServerlessStack(app, 'LearnnTag-serverless')
