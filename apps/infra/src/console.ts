import { fileURLToPath } from 'node:url'
import { CfnOutput, RemovalPolicy } from 'aws-cdk-lib'
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront'
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins'
import type * as lambda from 'aws-cdk-lib/aws-lambda'
import * as s3 from 'aws-cdk-lib/aws-s3'
import * as deployment from 'aws-cdk-lib/aws-s3-deployment'
import type { Construct } from 'constructs'

const SITE = fileURLToPath(new URL('../../console/dist', import.meta.url))

/** Page paths load the app. An error response would also rewrite the API's 403 and 404. */
const PAGE_FALLBACK = `function handler(event) {
  var request = event.request
  if (!/\\.[^/]+$/.test(request.uri)) request.uri = '/index.html'
  return request
}`

/** The web console (ADR-015): static site and API behind one CloudFront origin. */
export function createConsoleSite(scope: Construct, api: lambda.FunctionUrl): void {
  const bucket = new s3.Bucket(scope, 'ConsoleSite', {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    enforceSSL: true,
    removalPolicy: RemovalPolicy.DESTROY,
  })
  const shared = {
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
  }
  const distribution = new cloudfront.Distribution(scope, 'ConsoleDistribution', {
    defaultRootObject: 'index.html',
    defaultBehavior: {
      ...shared,
      origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
      functionAssociations: [
        {
          eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          function: new cloudfront.Function(scope, 'ConsolePageFallback', {
            code: cloudfront.FunctionCode.fromInline(PAGE_FALLBACK),
            runtime: cloudfront.FunctionRuntime.JS_2_0,
          }),
        },
      ],
    },
    additionalBehaviors: {
      '/api/*': {
        ...shared,
        origin: new origins.FunctionUrlOrigin(api),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
    },
  })
  // No-cache instead of an invalidation, which would need a wildcard grant on CloudFront.
  new deployment.BucketDeployment(scope, 'ConsoleDeployment', {
    sources: [deployment.Source.asset(SITE)],
    destinationBucket: bucket,
    cacheControl: [deployment.CacheControl.noCache()],
    retainOnDelete: false,
  })
  new CfnOutput(scope, 'ConsoleUrl', { value: `https://${distribution.distributionDomainName}` })
}
