//! Worker threads. Each lane keeps its order of work if it has one thread.

use crate::{
    app::{lock, Inbox},
    error::{AppError, ErrorKind},
    msg::Msg,
};
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{
        mpsc::{channel, Receiver, RecvTimeoutError, Sender},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

type Job<C> = Box<dyn FnOnce(&mut C) + Send>;

/// Threads end when the lane is dropped.
pub(crate) struct Lane<C>(Mutex<Sender<Job<C>>>);

impl<C: Send + 'static> Lane<C> {
    /// One thread per context; the context is what its jobs work on.
    pub fn new(name: &str, contexts: Vec<C>, inbox: Arc<Inbox>) -> Self {
        let (tx, rx) = channel::<Job<C>>();
        let rx: Arc<Mutex<Receiver<Job<C>>>> = Arc::new(Mutex::new(rx));
        for mut context in contexts {
            let (rx, inbox) = (rx.clone(), inbox.clone());
            let work = move || loop {
                let job = lock(&rx).recv();
                let Ok(job) = job else { return };
                // One bad answer must not cost a worker for the rest of the process.
                if catch_unwind(AssertUnwindSafe(|| job(&mut context))).is_err() {
                    inbox.push(Msg::Failed(AppError::new(
                        ErrorKind::Bug,
                        "Something went wrong in the app.",
                        "worker panicked",
                    )));
                }
            };
            std::thread::Builder::new()
                .name(name.into())
                .spawn(work)
                .expect("spawn worker");
        }
        Self(Mutex::new(tx))
    }

    pub fn run(&self, job: impl FnOnce(&mut C) + Send + 'static) {
        let _ = lock(&self.0).send(Box::new(job));
    }

    /// Run on the lane and wait for the answer. Not from the lane's own thread.
    pub fn ask<T: Send + 'static>(
        &self,
        job: impl FnOnce(&mut C) -> T + Send + 'static,
    ) -> Option<T> {
        let (tx, rx) = channel();
        self.run(move |c| {
            let _ = tx.send(job(c));
        });
        rx.recv().ok()
    }
}

pub(crate) struct Timers(Mutex<Sender<(Instant, Msg)>>);

impl Timers {
    pub fn new(inbox: Arc<Inbox>) -> Self {
        let (tx, rx) = channel::<(Instant, Msg)>();
        let work = move || {
            let mut waiting: Vec<(Instant, Msg)> = Vec::new();
            loop {
                let now = Instant::now();
                while let Some(i) = waiting.iter().position(|(at, _)| *at <= now) {
                    inbox.push(waiting.swap_remove(i).1);
                }
                let next = waiting
                    .iter()
                    .map(|(at, _)| at.saturating_duration_since(now))
                    .min();
                match rx.recv_timeout(next.unwrap_or(Duration::from_secs(3600))) {
                    Ok(t) => waiting.push(t),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        };
        std::thread::Builder::new()
            .name("jg-timer".into())
            .spawn(work)
            .expect("spawn timer");
        Self(Mutex::new(tx))
    }

    pub fn start(&self, after: Duration, msg: Msg) {
        let _ = lock(&self.0).send((Instant::now() + after, msg));
    }
}
