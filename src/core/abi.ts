/**
 * Decoding by position. viem decodes a tuple whose components all have names into an object by
 * assigning its keys, so a component named `__proto__` (a name the contract's deployer chose)
 * sets the object's prototype and its value is lost. Decoding with the names removed gives
 * arrays; callers put names back from the ABI when they show the values.
 */
import type { Abi, AbiParameter } from 'viem';

/** Parameters without their names, at every depth. */
export function unnamed(params: readonly AbiParameter[]): AbiParameter[] {
  return params.map(({ name: _name, ...param }) => {
    const components = (param as { components?: readonly AbiParameter[] }).components;
    return (components ? { ...param, components: unnamed(components) } : param) as AbiParameter;
  });
}

/** The ABI with every custom error's parameters unnamed, for decoding revert data. */
export function positionalErrors(abi: Abi): Abi {
  return abi.map(item => (item.type === 'error' ? { ...item, inputs: unnamed(item.inputs) } : item));
}
