// Identify vector select/drop operands using the Wasm validator's type stack.
// Everything else the scalarizer needs is explicit in the binary encoding.
use std::{
    env, fs,
    io::{self, Write},
};
use wasmparser::{
    FuncValidatorAllocations, Operator, Parser, ValType, ValidPayload, Validator, WasmFeatures,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let bytes = fs::read(env::args_os().nth(1).ok_or("expected a wasm file")?)?;
    if env::args_os().nth(2).is_some_and(|arg| arg == "--no-simd") {
        let features = WasmFeatures::default() - WasmFeatures::SIMD - WasmFeatures::RELAXED_SIMD;
        Validator::new_with_features(features).validate_all(&bytes)?;
        return Ok(());
    }
    let mut module = Validator::new();
    let mut allocations = FuncValidatorAllocations::default();
    let mut out = io::BufWriter::new(io::stdout().lock());
    for payload in Parser::new(0).parse_all(&bytes) {
        if let ValidPayload::Func(func, body) = module.payload(&payload?)? {
            let raw = &bytes[body.range()];
            if !raw.contains(&0xfd) && !raw.contains(&0x7b) {
                continue;
            }
            let mut validator = func.into_validator(allocations);
            let mut reader = body.get_binary_reader();
            validator.read_locals(&mut reader)?;
            let mut ops = body.get_operators_reader()?;
            while !ops.eof() {
                let (op, offset) = ops.read_with_offset()?;
                let depth = match op {
                    Operator::Select | Operator::TypedSelect { .. } => Some(1),
                    Operator::Drop => Some(0),
                    _ => None,
                };
                if depth.and_then(|d| validator.get_operand_type(d)) == Some(Some(ValType::V128)) {
                    writeln!(out, "{offset}")?;
                }
                validator.op(offset, &op)?;
            }
            allocations = validator.into_allocations();
        }
    }
    Ok(())
}
