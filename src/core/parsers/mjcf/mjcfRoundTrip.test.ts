import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { generateMujocoXML, type MujocoExportOptions } from './mjcfGenerator';
import { parseMJCF } from './mjcfParser';

const dom = new JSDOM();
globalThis.DOMParser = dom.window.DOMParser as typeof DOMParser;

function scene(actuators = '') {
  const robot = parseMJCF(`<mujoco model="demo">
    <asset><material name="tile" reflectance="0" specular="0.25" shininess="0.75"/></asset>
    <worldbody>
      <geom name="floor" type="plane" size="0 0 0.01" material="tile" conaffinity="0" friction="0.6"/>
      <body name="arm">
        <joint name="a" actuatorfrcrange="-2 3"/>
        <inertial mass="1" pos="0 0 0" diaginertia="1 1 1"/>
        <geom type="box" size=".2 .3 .4"/>
        <geom type="sphere" size=".1"/>
        <body name="tip"><joint name="b"/><geom type="sphere" size=".1"/></body>
      </body>
    </worldbody>
    ${actuators}
  </mujoco>`);
  assert.ok(robot);
  return robot;
}

function generate(robot: ReturnType<typeof scene>, options: MujocoExportOptions = {}) {
  const xml = generateMujocoXML(robot, options);
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  assert.equal(doc.querySelector('parsererror'), null);
  return doc;
}

test('MJCF shared geoms retain contact and material properties without merging independent edits', () => {
  const robot = scene();
  const doc = generate(robot);
  const floor = doc.querySelector('worldbody > geom')!;
  assert.equal(doc.querySelectorAll('worldbody > geom').length, 1);
  assert.equal(floor.getAttribute('size'), '0 0 0.01');
  assert.equal(floor.getAttribute('conaffinity'), '0');
  assert.equal(floor.getAttribute('friction'), '0.6');
  const material = doc.querySelector(`material[name="${floor.getAttribute('material')}"]`)!;
  assert.equal(material.getAttribute('reflectance'), '0');
  assert.equal(material.getAttribute('specular'), '0.25');
  assert.equal(material.getAttribute('shininess'), '0.75');
  assert.equal(doc.querySelectorAll('body[name="arm"] > geom').length, 2);
  robot.links.arm.collision.dimensions.x += 0.1;
  assert.equal(generate(robot).querySelectorAll('body[name="arm"] > geom').length, 3);
});

test('automatic MJCF export preserves passive joints and explicit actuator overrides', () => {
  const robot = scene();
  const doc = generate(robot);
  assert.equal(doc.querySelector('actuator'), null);
  assert.equal(doc.querySelector('joint[name="a"]')?.getAttribute('actuatorfrcrange'), '-2 3');
  assert.equal(generate(robot, { actuatorType: 'position' }).querySelectorAll('actuator > position').length, 2);
});

test('automatic MJCF export preserves actuator order, resolved defaults and joint renames', () => {
  const robot = scene(`<default><default class="drive"><motor gear="3"/></default></default>
    <actuator>
      <motor class="drive" name="first" joint="b" ctrlrange="-4 5"/>
      <position name="second" joint="a" kp="7"/>
      <motor name="third" joint="b" gear="-2"/>
    </actuator>`);
  robot.joints.b.name = 'renamed';
  const actuators = Array.from(generate(robot).querySelectorAll('actuator > *'));
  assert.deepEqual(actuators.map((a) => a.getAttribute('name')), ['first', 'second', 'third']);
  assert.equal(actuators[0].getAttribute('joint'), 'renamed');
  assert.equal(actuators[0].getAttribute('ctrlrange'), '-4 5');
  assert.equal(actuators[0].getAttribute('gear'), '3');
  assert.equal(actuators[1].getAttribute('kp'), '7');
  assert.equal(actuators[2].getAttribute('gear'), '-2');
  assert.equal(generate(robot, { includeActuators: false }).querySelector('actuator'), null);
});
