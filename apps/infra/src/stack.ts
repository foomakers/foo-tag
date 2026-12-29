import { Stack, type StackProps } from 'aws-cdk-lib'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as iam from 'aws-cdk-lib/aws-iam'
import type { Construct } from 'constructs'
import { createArchive } from './archive.js'
import type { TagConfig } from './config.js'

const hostCommands = (config: TagConfig, region: string): string[] => [
  'set -euo pipefail',
  'dnf install -y git nodejs22 nodejs22-npm',
  ...(config.provider === 'docker-pi'
    ? ['dnf install -y docker', 'systemctl enable --now docker', 'usermod -aG docker ec2-user']
    : []),
  ...serviceCommands(config, region),
]

const serviceCommands = ({ provider, repoUrl, ref }: TagConfig, region: string): string[] => {
  const envParam = `/foo-tag/${provider}/env`
  const tokenParam = `/foo-tag/${provider}/clone-token`
  return [
    'npm install -g pnpm@12.15.0',
    'install -d -o ec2-user -g ec2-user /opt/foo-tag',
    // Clone token (private repo) read from SSM, passed via git env config: never in argv, URL or remote config.
    `TOKEN=$(aws ssm get-parameter --name ${tokenParam} --with-decryption --region ${region} --query Parameter.Value --output text)`,
    `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraheader GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$TOKEN" | base64 -w0)" git clone ${repoUrl} /opt/foo-tag/app`,
    'unset TOKEN',
    'chown -R ec2-user:ec2-user /opt/foo-tag/app',
    `sudo -u ec2-user git -C /opt/foo-tag/app checkout ${ref}`,
    // Secrets live in operator-created SecureStrings, fetched at boot (never in the template).
    `(umask 077; aws ssm get-parameter --name ${envParam} --with-decryption --region ${region} --query Parameter.Value --output text > /opt/foo-tag/app/.env; echo SANDBOX_PROVIDER=${provider} >> /opt/foo-tag/app/.env)`,
    'chown ec2-user:ec2-user /opt/foo-tag/app/.env',
    'cd /opt/foo-tag/app && sudo -u ec2-user bash -c "pnpm install --frozen-lockfile && pnpm turbo run build --filter=@learnn/service..."',
    `cat > /etc/systemd/system/foo-tag.service <<'UNIT'
[Unit]
Description=FooTag (${provider})
After=network-online.target${provider === 'docker-pi' ? ' docker.service' : ''}

[Service]
User=ec2-user
WorkingDirectory=/opt/foo-tag/app
ExecStart=/usr/bin/node --env-file=.env apps/service/dist/main.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT`,
    'systemctl daemon-reload',
    'systemctl enable --now foo-tag.service',
  ]
}

export class TagStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { config: TagConfig }) {
    super(scope, id, props)
    this.node.setContext('@aws-cdk/aws-ec2:uniqueImdsv2TemplateName', true)
    const { provider, instanceType, volumeGib } = props.config

    createArchive(this)
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    })
    const userData = ec2.UserData.forLinux()
    userData.addCommands(...hostCommands(props.config, this.region))

    const host = new ec2.Instance(this, 'Host', {
      vpc,
      instanceType: new ec2.InstanceType(instanceType),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: ec2.AmazonLinuxCpuType.ARM_64,
      }),
      requireImdsv2: true,
      userData,
      role: new iam.Role(this, 'Role', {
        assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
        managedPolicies: [
          iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
        ],
      }),
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(volumeGib, { encrypted: true }),
        },
      ],
    })
    host.role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: ['env', 'clone-token'].map(name =>
          this.formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: `foo-tag/${provider}/${name}`,
          }),
        ),
      }),
    )
  }
}
