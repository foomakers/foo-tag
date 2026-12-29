import { CfnOutput, Duration, RemovalPolicy } from 'aws-cdk-lib'
import * as s3 from 'aws-cdk-lib/aws-s3'
import type { Construct } from 'constructs'

/** Keep run outputs and manifests when expiring named sandbox patches (ADR-027). */
export function createArchive(scope: Construct): void {
  const days = Number(scope.node.tryGetContext('patchRetentionDays') ?? 30)
  if (!Number.isSafeInteger(days) || days <= 0)
    throw new Error('patchRetentionDays must be a positive integer')

  const bucket = new s3.Bucket(scope, 'Archive', {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    enforceSSL: true,
    removalPolicy: RemovalPolicy.RETAIN,
    lifecycleRules: [{ prefix: 'patches/', expiration: Duration.days(days) }],
  })
  new CfnOutput(scope, 'ArchiveBucket', { value: bucket.bucketName })
}
