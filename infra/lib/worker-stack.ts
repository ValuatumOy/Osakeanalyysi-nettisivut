import { Stack, StackProps, Duration } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as path from 'path';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import { StageConfig } from './config';

export interface WorkerStackProps extends StackProps {
  config: StageConfig;
  ordersTable: dynamodb.ITable;
  catalogStateTable: dynamodb.ITable;
  pdfBucket: s3.IBucket;
  alertsTopic: sns.ITopic;
}

/**
 * The reconciler + reaper worker. Event-driven with a scheduled
 * backstop — async-invoked by the API on fresh orders, swept by EventBridge
 * every 5 minutes, reaped daily. Reserved concurrency 1 replaces the old
 * in-process single-flight guard.
 */
export class WorkerStack extends Stack {
  readonly workerFunction: NodejsFunction;

  constructor(scope: Construct, id: string, props: WorkerStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.workerFunction = new NodejsFunction(this, 'WorkerFunction', {
      functionName: `AiEquityReportsWorker${config.suffix}`,
      entry: path.join(__dirname, '../../server/lambda/worker.js'),
      projectRoot: path.join(__dirname, '../..'),
      depsLockFilePath: path.join(__dirname, '../../package-lock.json'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 1024,
      timeout: Duration.minutes(10),
      reservedConcurrentExecutions: 1,
      logGroup: new logs.LogGroup(this, 'WorkerLogs', {
        logGroupName: `/aws/lambda/AiEquityReportsWorker${config.suffix}`,
        retention: logs.RetentionDays.ONE_MONTH,
      }),
      bundling: { minify: false, sourcesContent: false },
      environment: {
        STAGE: config.stage,
        ORDERS_TABLE: props.ordersTable.tableName,
        CATALOG_STATE_TABLE: props.catalogStateTable.tableName,
        REPORT_PDF_BUCKET: props.pdfBucket.bucketName,
        REPORT_PDF_PREFIX: 'reports/pdfs/',
        REPORT_PDF_BASE_URL: config.pdfBaseUrl,
        SECRETS_SSM_PREFIX: config.secretsPrefix,
        SITE_URL: config.siteUrl,
        // Reconciler cadence: poll the engine inside one
        // invocation (~8 min window, 20 s apart). The first live test render
        // took ~27 min (78 polls) — a real AI research pipeline, not a
        // template fill — so the budget is 150 polls (~50 min) to give slow
        // renders room while still failing jobs that outlive the engine's two-hour hard timeout.
        RECONCILER_POLL_WINDOW_MS: '480000',
        RECONCILER_POLL_DELAY_MS: '20000',
        RECONCILER_MAX_POLLS: '390',
        EMIT_ORDER_METRICS: 'true',
        // Refresh the company's FMP data in Trunk before rendering, so a
        // fresh report reflects current figures: Wisdom for prod, trunkdev
        // for test (config.fmpImportUrl). The bearer token comes from SSM
        // (fmp-import-token); aspId uses the code default.
        FRESH_IMPORT_ENABLED: this.node.tryGetContext('freshImportEnabled') ?? String(config.freshImportEnabled),
        FMP_IMPORT_URL: config.fmpImportUrl,
        // Fill the company's missing report periods in Trunk before rendering
        // (server/collector-client.js); replaces the FMP import above.
        GAP_FILL_ENABLED: this.node.tryGetContext('gapFillEnabled') ?? String(config.gapFillEnabled),
        COLLECTOR_IMPORTER_FUNCTION: config.collector.importerFunction,
        COLLECTOR_REPORT_IMPORT_TABLE: config.collector.reportImportTable,
        COLLECTOR_IMPORT_GROUPS_TABLE: config.collector.importGroupsTable,
        // Where a new company is read back by ISIN once the collector has created it.
        ...(config.trunkRestBase ? { TRUNK_REST_BASE: config.trunkRestBase } : {}),
        // Reports rendered from a pinned Trunk model (config.engineFidByTicker).
        ENGINE_FID_BY_TICKER: JSON.stringify(config.engineFidByTicker),
        // Delivered fresh reports are published for resale right away. No
        // RESALE_PRICE_EUR: the catalog prices every paid report at the flat
        // ready-report price, so sidecars carry no price.
        RESALE_ENABLED: this.node.tryGetContext('resaleEnabled') ?? 'true',
        REAPER_DRY_RUN: this.node.tryGetContext('reaperDryRun') ?? 'true',
        ...(config.pdfEngineUrl ? { PDF_ENGINE_URL: config.pdfEngineUrl } : {}),
      },
    });

    // Grants: tables, bucket, SES, engine invoke, secrets.
    props.ordersTable.grantReadWriteData(this.workerFunction);
    props.catalogStateTable.grantReadWriteData(this.workerFunction);
    props.pdfBucket.grantReadWrite(this.workerFunction);
    this.workerFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:SendEmail'],
      resources: ['*'],
    }));
    if (config.engineFunctionArn) {
      this.workerFunction.addToRolePolicy(new iam.PolicyStatement({
        actions: ['lambda:InvokeFunctionUrl', 'lambda:InvokeFunction'],
        resources: [config.engineFunctionArn],
      }));
    }
    // Gap fill: start the collector's importer (async invoke only) and read
    // back its request rows and the import groups. Read-only on both tables.
    this.workerFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['lambda:InvokeFunction'],
      resources: [`arn:aws:lambda:${this.region}:${this.account}:function:${config.collector.importerFunction}`],
    }));
    this.workerFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:Query'],
      resources: [`arn:aws:dynamodb:${this.region}:${this.account}:table/${config.collector.reportImportTable}`],
    }));
    this.workerFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:GetItem'],
      resources: [`arn:aws:dynamodb:${this.region}:${this.account}:table/${config.collector.importGroupsTable}`],
    }));
    this.workerFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameters', 'ssm:GetParameter'],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter${config.secretsPrefix}/*`,
      ],
    }));

    // Backstop sweep — what recovers crashed invocations and lost events.
    new events.Rule(this, 'SweepRule', {
      ruleName: `AiEquityReportsWorkerSweep${config.suffix}`,
      schedule: events.Schedule.rate(Duration.minutes(5)),
      targets: [new eventsTargets.LambdaFunction(this.workerFunction, {
        event: events.RuleTargetInput.fromObject({ action: 'tick', reason: 'sweep' }),
      })],
    });

    // Daily reaper (hides expired resales, never deletes).
    new events.Rule(this, 'ReapRule', {
      ruleName: `AiEquityReportsWorkerReap${config.suffix}`,
      schedule: events.Schedule.cron({ minute: '15', hour: '3' }),
      targets: [new eventsTargets.LambdaFunction(this.workerFunction, {
        event: events.RuleTargetInput.fromObject({ action: 'reap' }),
      })],
    });

    // ── alarms ──────────────────────────────────────────────────
    const alarmAction = new cloudwatchActions.SnsAction(props.alertsTopic);

    // Catches what the handler's reportError email cannot: timeouts and
    // crashes outside the handler's catch. Requires an error in two
    // consecutive 15-minute windows so a one-off timeout stays quiet. Not
    // "2+ errors in one window": a worker hanging on every run times out
    // only every 10 minutes (sweeps in between are throttled, not errors),
    // which can be just 1 error per window.
    new cloudwatch.Alarm(this, 'WorkerErrorsAlarm', {
      alarmName: `AiEquityReportsWorkerErrors${config.suffix}`,
      alarmDescription: 'Worker Lambda reported errors in two consecutive 15-minute windows (timeouts or crashes; caught errors also email)',
      metric: this.workerFunction.metricErrors({ period: Duration.minutes(15), statistic: 'Sum' }),
      threshold: 1,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(alarmAction);

    // EMF gauges emitted by reconciler.tick() (server/reconciler.js).
    const orderMetric = (name: string) => new cloudwatch.Metric({
      namespace: 'AiEquityReports',
      metricName: name,
      dimensionsMap: { Stage: config.stage },
      statistic: 'Maximum',
      period: Duration.minutes(15),
    });

    new cloudwatch.Alarm(this, 'OrdersFailedAlarm', {
      alarmName: `AiEquityReportsOrdersFailed${config.suffix}`,
      alarmDescription: 'An order is FAILED (last 24h) — the buyer paid and needs manual handling',
      metric: orderMetric('OrdersFailedRecent'),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(alarmAction);

    new cloudwatch.Alarm(this, 'OrdersStuckAlarm', {
      alarmName: `AiEquityReportsOrdersStuck${config.suffix}`,
      alarmDescription: 'An order has sat in NEW/IMPORTING for over 30 minutes',
      metric: orderMetric('OrdersStuck'),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(alarmAction);
  }
}
