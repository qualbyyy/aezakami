use jni::objects::{JClass, JObject, JString, JValue};
use jni::sys::jstring;
use jni::JNIEnv;
use std::time::Instant;
use tinyasr::{Event, Models, Options, Session, Word};

fn append_words(text: &mut String, words: &[Word]) {
    for word in words {
        if !word.join && !text.is_empty() {
            text.push(' ');
        }
        text.push_str(&word.text);
    }
}

fn emit(env: &mut JNIEnv<'_>, source: &JObject<'_>, text: &str, event: i32) -> Result<(), String> {
    let java_text = env.new_string(text).map_err(|err| err.to_string())?;
    env.call_method(
        source,
        "onTranscript",
        "(Ljava/lang/String;I)V",
        &[JValue::Object(java_text.as_ref()), JValue::Int(event)],
    )
    .map_err(|err| err.to_string())?;
    env.delete_local_ref(java_text)
        .map_err(|err| err.to_string())
}

fn recognize(
    env: &mut JNIEnv<'_>,
    asr: &JString<'_>,
    vad: &JString<'_>,
    locale: &JString<'_>,
    source: &JObject<'_>,
) -> Result<(), String> {
    let asr: String = env.get_string(asr).map_err(|err| err.to_string())?.into();
    let vad: String = env.get_string(vad).map_err(|err| err.to_string())?.into();
    let locale: String = env
        .get_string(locale)
        .map_err(|err| err.to_string())?
        .into();
    let models = Models::load_file(asr, vad).map_err(str::to_owned)?;
    let started = Instant::now();
    let mut session = Session::new(
        &models,
        &locale,
        Options {
            clock: Some(Box::new(move || started.elapsed().as_secs_f64())),
            beam: 2,
            low_cpu: true,
            ..Options::default()
        },
    )?;

    let mut samples = [0f32; 1600];
    let java_samples = env
        .new_float_array(samples.len() as i32)
        .map_err(|err| err.to_string())?;
    let mut committed = String::new();
    let mut speaking = false;
    loop {
        let count = env
            .call_method(
                source,
                "readSamples",
                "([F)I",
                &[JValue::Object(java_samples.as_ref())],
            )
            .and_then(|value| value.i())
            .map_err(|err| err.to_string())?;
        if count < 0 {
            return Ok(());
        }
        let ending = count == 0;
        let events = if ending {
            session.finish()
        } else {
            let count = (count as usize).min(samples.len());
            env.get_float_array_region(&java_samples, 0, &mut samples[..count])
                .map_err(|err| err.to_string())?;
            session.push(&samples[..count])
        };
        for event in events {
            match event {
                Event::Partial { open, tail } => {
                    let has_words = !open.is_empty() || !tail.is_empty();
                    let mut text = committed.clone();
                    append_words(&mut text, &open);
                    append_words(&mut text, &tail);
                    if has_words && !speaking {
                        speaking = true;
                        emit(env, source, &text, 1)?;
                    } else {
                        emit(env, source, &text, 0)?;
                    }
                }
                Event::Commit(words) => {
                    append_words(&mut committed, &words);
                    speaking = false;
                    emit(env, source, &committed, 2)?;
                }
                Event::Replace(words) => {
                    committed.clear();
                    append_words(&mut committed, &words);
                }
                Event::Eou { .. } => {}
            }
        }
        if ending {
            emit(env, source, &committed, 3)?;
            return Ok(());
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_ru_qualby_aezakamiai_AndroidDictation_nativeRecognize<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    asr: JString<'local>,
    vad: JString<'local>,
    locale: JString<'local>,
    source: JObject<'local>,
) -> jstring {
    match recognize(&mut env, &asr, &vad, &locale, &source) {
        Ok(()) => std::ptr::null_mut(),
        Err(err) => env
            .new_string(err)
            .map(JString::into_raw)
            .unwrap_or(std::ptr::null_mut()),
    }
}
