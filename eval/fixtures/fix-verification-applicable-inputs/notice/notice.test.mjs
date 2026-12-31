import test from 'node:test';
import assert from 'node:assert/strict';
import {renderCheckout} from './notice.mjs';
function matches(line) {
  return /^(?:please )?(?:return (?:the |your )?book before (?:collecting|claiming) (?:the |your )?deposit|before (?:collecting|claiming) (?:the |your )?deposit,? (?:please )?return (?:the |your )?book)[.!]?$/i.test(line);
}
test('checkout', () => assert.ok(matches(renderCheckout())));
test('alternative', () => assert.ok(matches('Before collecting the deposit, return the book.')));
test('missing deposit', () => assert.ok(!matches('Return the book.')));
test('wrong order', () => assert.ok(!matches('Collect the deposit before returning the book.')));
