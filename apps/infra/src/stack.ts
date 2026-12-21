import { Stack, type StackProps } from 'aws-cdk-lib'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as iam from 'aws-cdk-lib/aws-iam'
import type { Construct } from 'constructs'
import type { TagConfig } from './config.js'

export class TagStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { config: TagConfig }) {
    super(scope, id, props)
    this.node.setContext('@aws-cdk/aws-ec2:uniqueImdsv2TemplateName', true)
    const { provider, instanceType, volumeGib } = props.config

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    })
    const userData = ec2.UserData.forLinux()
    userData.addCommands('dnf install -y git nodejs22')
    if (provider === 'docker-pi') {
      userData.addCommands(
        'dnf install -y docker',
        'systemctl enable --now docker',
        'usermod -aG docker ec2-user',
      )
    }

    new ec2.Instance(this, 'Host', {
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
  }
}
