import assert from 'node:assert/strict';
import test from 'node:test';
import type { RobotFile } from '@/types';
import { collectRelatedSourceEntries } from './sourceReferenceGraph';

test('reference traversal visits cycles once, ignores comments and retains source metadata', () => {
  const rootFile: RobotFile = {
    name: 'robot/main.xml',
    format: 'mjcf',
    content: '<mujoco><include file="part.xml"/><!-- <include file="ignored.xml"/> --></mujoco>',
  };
  const availableFiles: RobotFile[] = [rootFile, {
    name: 'robot/part.xml',
    format: 'mjcf',
    content: '<mujocoinclude/>',
    blobUrl: 'blob:part',
  }, {
    name: 'robot/ignored.xml',
    format: 'mjcf',
    content: '<mujocoinclude/>',
  }];
  const originalFiles = structuredClone(availableFiles);
  const content = '<mujocoinclude><include file="main.xml"/></mujocoinclude>';
  const entries = collectRelatedSourceEntries({
    rootFile,
    availableFiles,
    allFileContents: { 'robot/part.xml': content },
  });

  assert.deepEqual(entries, [{
    path: 'robot/part.xml',
    format: 'mjcf',
    content,
    blobUrl: 'blob:part',
  }]);
  assert.deepEqual(availableFiles, originalFiles);
});

test('Xacro package references keep their package scope and omit unresolved files', () => {
  const rootFile: RobotFile = {
    name: 'robot/main.xacro',
    format: 'xacro',
    content: '<robot><xacro:include filename="$(find arm)/part.xacro"/>'
      + '<xacro:include filename="$(find missing)/part.xacro"/></robot>',
  };
  const entries = collectRelatedSourceEntries({
    rootFile,
    availableFiles: [],
    allFileContents: {
      'assets/arm/part.xacro': '<robot/>',
      'assets/other/part.xacro': '<robot/>',
    },
  });

  assert.deepEqual(entries.map((entry) => entry.path), ['assets/arm/part.xacro']);
});

test('USD references share virtual path resolution and exclude texture resources', () => {
  const rootFile: RobotFile = {
    name: 'robot/layers/main.usda',
    format: 'usd',
    content: '#usda 1.0\n(subLayers = [@../base.usda@, @../base.usda@])\nasset texture = @../albedo.png@',
  };
  const entries = collectRelatedSourceEntries({
    rootFile,
    availableFiles: [],
    allFileContents: { 'robot/base.usda': '#usda 1.0', 'robot/albedo.png': '' },
  });

  assert.deepEqual(entries.map((entry) => entry.path), ['robot/base.usda']);
});

for (const format of ['mjcf', 'xacro'] as const) {
  test(`${format} resolves dot segments from the bundle root before matching basenames`, () => {
    const rootFile: RobotFile = format === 'mjcf'
      ? { name: 'main.xml', format, content: '<mujoco><include file="parts/../arm.inc"/></mujoco>' }
      : { name: 'main.xacro', format, content: '<robot><xacro:include filename="parts/../arm.inc"/></robot>' };
    const entries = collectRelatedSourceEntries({
      rootFile,
      availableFiles: [],
      allFileContents: { 'other/arm.inc': '<robot/>', 'arm.inc': '<robot/>' },
    });
    assert.deepEqual(entries.map((entry) => entry.path), ['arm.inc']);
  });
}

test('Xacro resolves nested include expressions in order with shared properties and local paths', () => {
  const rootFile: RobotFile = {
    name: 'main.xacro',
    format: 'xacro',
    content: `<robot>
      <xacro:arg name="folder" default="parts"/>
      <xacro:include filename="$(arg folder)/settings.inc"/>
      <xacro:include filename="\${model}.inc"/>
      <xacro:include filename="\${unknown}/wrong.inc"/>
      <!-- <xacro:include filename="wrong.inc"/> -->
    </robot>`,
  };
  const entries = collectRelatedSourceEntries({
    rootFile,
    availableFiles: [rootFile],
    allFileContents: {
      'other/arm.inc': '<robot/>',
      'other/wrong.inc': '<robot/>',
      'parts/settings.inc': `<robot>
        <xacro:property name="model" value="arm"/>
        <xacro:include filename="\${model}.inc"/>
      </robot>`,
      'parts/arm.inc': '<robot><xacro:include filename="../main.xacro"/></robot>',
      'arm.inc': '<robot/>',
    },
  });
  assert.deepEqual(entries.map((entry) => entry.path), [
    'parts/settings.inc', 'parts/arm.inc', 'arm.inc',
  ]);
});

test('an incomplete Xacro draft keeps independent source tabs when a YAML property is missing', () => {
  const rootFile: RobotFile = {
    name: 'robot.xacro',
    format: 'xacro',
    content: `<robot>
      <xacro:property name="config" value="\${xacro.load_yaml('missing.yaml')}"/>
      <xacro:include filename="\${config['part']}/arm.inc"/>
      <xacro:include filename="base.inc"/>
    </robot>`,
  };
  const entries = collectRelatedSourceEntries({
    rootFile,
    availableFiles: [],
    allFileContents: { 'other/arm.inc': '<robot/>', 'base.inc': '<robot/>' },
  });
  assert.deepEqual(entries.map((entry) => entry.path), ['base.inc']);
});

test('Xacro registers repeated namespaces and follows macro arguments without duplicating tabs', () => {
  const rootFile: RobotFile = {
    name: 'main.xacro',
    format: 'xacro',
    content: `<robot>
      <xacro:include filename="props.inc" ns="left"/>
      <xacro:include filename="props.inc" ns="right"/>
      <xacro:include filename="\${right.model}.inc"/>
      <xacro:macro name="attach" params="part">
        <xacro:include filename="parts/\${part}.inc"/>
      </xacro:macro>
      <xacro:attach part="hand"/>
    </robot>`,
  };
  const entries = collectRelatedSourceEntries({
    rootFile,
    availableFiles: [],
    allFileContents: {
      'props.inc': '<robot><xacro:property name="model" value="arm"/></robot>',
      'arm.inc': '<robot/>',
      'parts/hand.inc': '<robot/>',
    },
  });
  assert.deepEqual(entries.map((entry) => entry.path), ['props.inc', 'arm.inc', 'parts/hand.inc']);
});
